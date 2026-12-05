## Mục tiêu

- Lưu mật khẩu đúng cách bằng argon2id hoặc bcrypt, và giải thích được vì sao không dùng SHA-256.
- So sánh session và JWT, biết chọn cái nào cho từng tình huống.
- Thiết kế access token + refresh token có rotation và phát hiện token bị dùng lại.
- Biết lưu token ở đâu trên browser và mobile, hiểu đánh đổi giữa XSS và CSRF.
- Viết Guard xác thực trong NestJS.

## Khái niệm

**Authentication** trả lời câu hỏi "bạn là ai". **Authorization** trả lời "bạn được làm gì". Bài này tập trung vào authentication. Phần authorization chỉ nhắc ở mức Guard và kiểm tra quyền theo firm (multi-tenant).

### Hash mật khẩu: vì sao không phải SHA-256

SHA-256 được thiết kế để **nhanh**. Một GPU tính được hàng tỷ SHA-256 mỗi giây. Khi DB bị lộ, kẻ tấn công thử cả từ điển mật khẩu phổ biến trong vài phút. Không có salt thì còn tệ hơn: hai user cùng mật khẩu có cùng hash, và có thể tra bằng rainbow table dựng sẵn. Thêm salt chỉ chặn được rainbow table, không giải quyết được vấn đề tốc độ.

Mật khẩu cần một hàm **chậm có chủ đích, chỉnh được độ khó, có salt riêng cho từng user**:

| Thuật toán | Đặc điểm |
|---|---|
| **argon2id** | Thắng Password Hashing Competition 2015, tốn cả CPU lẫn RAM (memory-hard) nên GPU/ASIC khó tăng tốc. Lựa chọn đầu tiên theo OWASP. |
| **bcrypt** | Lâu đời, có ở mọi nơi, chỉnh bằng `cost`. Chỉ dùng 72 byte đầu của mật khẩu, và không memory-hard. |
| **scrypt** | Memory-hard, có sẵn trong `node:crypto` nếu không muốn thêm dependency. |

Salt nằm luôn trong chuỗi kết quả (`$argon2id$v=19$m=65536,t=3,p=4$<salt>$<hash>`), không cần cột riêng. Khi tăng tham số theo thời gian, rehash lúc user đăng nhập thành công (`argon2.needsRehash`). Hai package `argon2` và `bcrypt` là native addon, hash chạy trên thread pool của libuv nên không chặn event loop. Tuy vậy endpoint login vẫn là mục tiêu DoS, nên cần rate limit (xem bài Bảo mật ứng dụng Node.js).

Ngược lại, **refresh token và API key là chuỗi ngẫu nhiên 256-bit**, không phải mật khẩu do người đặt. Không thể brute force nên SHA-256 là đủ để lưu chúng, và tra cứu được bằng index.

### Session hay JWT

| | Session (stateful) | JWT (stateless) |
|---|---|---|
| Client giữ | ID ngẫu nhiên trong cookie | Token chứa claims, có chữ ký |
| Server giữ | Dữ liệu session trong Redis/DB | Không giữ gì (chỉ secret/key) |
| Mỗi request | Một lần tra Redis | Verify chữ ký, không I/O |
| Thu hồi | Xoá session là xong | Không thu hồi được trước `exp`, trừ khi có denylist (lại thành stateful) |
| Nhiều service | Cần store dùng chung | Service nào có public key cũng tự verify được |

Web app có một backend thì **session cookie** đơn giản và dễ thu hồi hơn. Có nhiều service, có mobile app hay client bên thứ ba thì dùng **JWT access token ngắn hạn + refresh token stateful**.

Ghi nhớ về JWT: payload chỉ là base64url, **không mã hoá**, ai cũng đọc được. Đừng đặt dữ liệu nhạy cảm vào đó. HS256 dùng chung một secret để ký và verify. RS256/ES256 ký bằng private key, verify bằng public key (công bố qua JWKS), hợp khi có nhiều service. Khi verify luôn chỉ định `algorithms`, kiểm tra `exp`, `iss`, `aud` để tránh tấn công `alg: none` hay algorithm confusion.

### Access token, refresh token và rotation

- **Access token**: JWT sống 5–15 phút, gửi qua header `Authorization: Bearer ...`. Bị lộ thì thiệt hại có giới hạn thời gian.
- **Refresh token**: chuỗi ngẫu nhiên (opaque) sống 7–30 ngày. Server lưu **hash** của nó trong DB. Chỉ dùng để gọi `/auth/refresh`.
- **Rotation**: mỗi lần refresh, token cũ bị đánh dấu đã dùng, và server cấp token mới cùng một "family" (chuỗi token sinh ra từ một lần đăng nhập).
- **Reuse detection**: nếu một token **đã dùng** lại được gửi lên, nghĩa là có hai bên đang giữ nó, tức token đã bị đánh cắp. Server thu hồi cả family, cả kẻ trộm lẫn user thật phải đăng nhập lại.
- Logout thì thu hồi family. Đổi mật khẩu thì thu hồi mọi family của user.
- Bẫy: hai tab cùng refresh một lúc sẽ bị nhận nhầm là reuse. Client phải gom thành một lần refresh duy nhất (single-flight), hoặc server cho một khoảng ân hạn vài giây.

### Lưu token ở đâu trên browser

- **localStorage**: JS nào cũng đọc được. Chỉ cần một lỗi XSS (hoặc một package npm độc hại) là token bị gửi về máy kẻ tấn công và dùng từ đó.
- **Cookie `HttpOnly`**: JS không đọc được, nhưng trình duyệt tự gửi cookie kèm request nên dễ bị **CSRF**. Phòng bằng `SameSite=Lax` hoặc `Strict`, CSRF token cho request thay đổi dữ liệu, và kiểm tra header `Origin`.
- **Cách hay dùng cho SPA**: access token giữ trong bộ nhớ (biến JS), refresh token trong cookie `HttpOnly; Secure; SameSite=Strict; Path=/auth/refresh`. Khi reload trang, gọi `/auth/refresh` để lấy access token mới.
- **React Native**: lưu refresh token trong Keychain/Keystore (`expo-secure-store`, `react-native-keychain`), không lưu trong AsyncStorage (không mã hoá).

`HttpOnly` không chống được XSS. Kẻ tấn công vẫn gọi API được ngay trong trình duyệt nạn nhân, chỉ là không mang token đi nơi khác được. XSS phải được chặn ở gốc bằng escape output và CSP.

## Ví dụ

Hash mật khẩu (`npm i argon2`):

```js
import argon2 from 'argon2';

// Mặc định của thư viện: argon2id, memoryCost 64 MiB, timeCost 3, parallelism 4
const hash = await argon2.hash('correct horse battery staple');
console.log(hash); // $argon2id$v=19$m=65536,t=3,p=4$...$...

await argon2.verify(hash, 'correct horse battery staple'); // true
await argon2.verify(hash, 'wrong');                        // false
argon2.needsRehash(hash, { memoryCost: 2 ** 17 });          // true => hash lại khi login
```

Login không để lộ email nào đã đăng ký (cùng thông báo lỗi, cùng thời gian phản hồi):

```js
const DUMMY_HASH = await argon2.hash('dummy-password-for-timing');

export async function verifyLogin(email, password) {
  const { rows: [user] } = await pool.query(
    'SELECT id, firm_id, role, password_hash FROM users WHERE email = $1', [email.toLowerCase()]);
  // Không có user vẫn chạy verify, để kẻ tấn công không đo thời gian mà dò được email
  const ok = await argon2.verify(user?.password_hash ?? DUMMY_HASH, password);
  return ok && user ? user : null; // controller trả 401 "Email hoặc mật khẩu không đúng"
}
```

Refresh token có rotation và phát hiện reuse (dùng `pool`, `withTransaction` từ bài Index, transaction và N+1):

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
  return token; // chỉ gửi token gốc cho client, DB chỉ có hash
}

export async function rotateRefreshToken(presented) {
  const result = await withTransaction(async (db) => {
    const { rows: [t] } = await db.query(
      `SELECT id, user_id, family_id, expires_at, used_at, revoked_at
         FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE`, [sha256(presented)]);
    if (!t || t.revoked_at || t.expires_at <= new Date()) return { error: 'invalid' };
    if (t.used_at) {
      // Token đã dùng bị gửi lại => bị đánh cắp. Thu hồi cả family.
      await db.query('UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1', [t.family_id]);
      return { error: 'reuse' }; // return chứ không throw: throw sẽ ROLLBACK luôn lệnh thu hồi
    }
    await db.query('UPDATE refresh_tokens SET used_at = now() WHERE id = $1', [t.id]);
    return { userId: t.user_id, refreshToken: await issueRefreshToken(db, t.user_id, t.family_id) };
  });
  if (result.error) throw new Error(`refresh_${result.error}`); // controller map sang 401
  return result; // controller ký access token mới cho result.userId
}
```

Gửi refresh token bằng cookie trong controller (Express):

```ts
res.cookie('rt', refreshToken, {
  httpOnly: true,         // JS không đọc được
  secure: true,           // chỉ gửi qua HTTPS
  sameSite: 'strict',     // không gửi kèm request từ site khác => chặn CSRF
  path: '/auth/refresh',  // không gửi kèm mọi request khác
  maxAge: 30 * 24 * 60 * 60 * 1000,
});
```

Guard trong NestJS (`npm i @nestjs/jwt`). Đăng ký global, route nào công khai thì đánh dấu `@Public()`:

```ts
// auth.guard.ts
import { CanActivate, ExecutionContext, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';

export const IS_PUBLIC = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC, true);

// sub là string theo chuẩn JWT (và `pg` cũng trả bigint dạng string)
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
      throw new UnauthorizedException(); // hết hạn, sai chữ ký, sai issuer... đều là 401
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
  providers: [{ provide: APP_GUARD, useClass: AuthGuard }], // mọi route đều cần token
})
export class AuthModule {}
```

Ký token: `await this.jwt.signAsync({ sub: String(user.id), firmId: String(user.firm_id), role: user.role })`. Ở service, mọi query đều phải lọc theo `req.user.firmId`, vì có token hợp lệ không có nghĩa là được xem hợp đồng của firm khác.

## Lỗi thường gặp

- **Hash mật khẩu bằng `sha256`/`md5`**, hoặc tự chế "sha256 + salt lặp 1000 lần".
- **Thông báo lỗi khác nhau** cho "email không tồn tại" và "sai mật khẩu", hoặc trả về nhanh hơn khi email không tồn tại. Cả hai đều cho phép dò danh sách user.
- **Đặt dữ liệu nhạy cảm trong JWT payload**, hoặc tin vào claim mà không verify (`jwt.decode` thay vì `verify`).
- **Access token sống nhiều ngày** mà không có cách thu hồi. Lộ một lần là mất quyền kiểm soát nhiều ngày.
- **Lưu refresh token nguyên văn trong DB.** DB bị lộ là mọi phiên đăng nhập bị chiếm. Hãy lưu hash.
- **Cookie thiếu `Secure`/`SameSite`**, hoặc dùng cookie mà không có biện pháp nào chống CSRF.
- **Nhầm authentication với authorization**: Guard chỉ xác nhận token hợp lệ, còn quyền truy cập từng tài nguyên vẫn phải kiểm tra (IDOR).

## Câu hỏi phỏng vấn

**1. Vì sao không dùng SHA-256 để hash mật khẩu? Chọn argon2 hay bcrypt?**

> Gợi ý: SHA-256 nhanh nên brute force bằng GPU rất rẻ. Thiếu salt thì còn bị rainbow table. Cần hàm chậm có chủ đích, có salt, chỉnh được độ khó: argon2id (memory-hard, OWASP khuyến nghị) hoặc bcrypt (giới hạn 72 byte, không memory-hard). Chỉnh tham số để một lần hash mất khoảng vài chục đến vài trăm ms trên server thật, rehash khi tăng tham số. SHA-256 vẫn hợp để lưu token ngẫu nhiên entropy cao như refresh token hay API key.

**2. Session hay JWT? Khi nào chọn cái nào?**

> Gợi ý: Session lưu state ở server, thu hồi ngay lập tức, cookie nhỏ, nhưng cần store dùng chung (Redis) khi scale. JWT tự chứa claims, verify không cần I/O, hợp với nhiều service và mobile, nhưng không thu hồi được trước khi hết hạn và claims có thể cũ (role đã đổi). Thực tế hay dùng lai: access JWT ngắn hạn cộng refresh token stateful. Một web app một backend thì session cookie thường là lựa chọn đơn giản và an toàn hơn.

**3. Làm sao "logout" hoặc thu hồi một JWT?**

> Gợi ý: Bản chất là không thu hồi được. Các cách giảm thiểu: access token sống ngắn (5–15 phút) và thu hồi refresh token. Cần thu hồi ngay (khoá tài khoản, lộ token) thì dùng denylist theo `jti` trong Redis với TTL bằng thời gian sống còn lại của token, hoặc lưu `tokenVersion` của user rồi so sánh với claim. Cả hai cách đều thêm lại một lần tra cứu state.

**4. Refresh token rotation và reuse detection hoạt động thế nào?**

> Gợi ý: Mỗi lần refresh, token cũ bị đánh dấu đã dùng và token mới thuộc cùng family được cấp. Nếu token đã dùng lại xuất hiện thì có hai bên đang giữ nó, nên thu hồi cả family và buộc đăng nhập lại. Lưu hash token, dùng `FOR UPDATE` để hai request refresh song song không cùng thành công. Xử lý trường hợp nhiều tab bằng single-flight ở client hoặc khoảng ân hạn ngắn.

**5. Lưu token ở localStorage hay cookie? CSRF xử lý thế nào?**

> Gợi ý: localStorage dễ dùng nhưng XSS là mất token. Cookie `HttpOnly; Secure` không bị JS đọc nhưng tự gửi kèm nên phải chống CSRF: `SameSite=Lax/Strict`, CSRF token (synchronizer hoặc double-submit) cho request thay đổi state, kiểm tra `Origin`. Phương án cân bằng: access token trong bộ nhớ, refresh token trong cookie httpOnly giới hạn `Path=/auth/refresh`. Mobile dùng Keychain/Keystore.

**6. Hệ thống nhiều công ty luật dùng chung. Làm sao chắc chắn luật sư firm A không đọc được hợp đồng firm B?**

> Gợi ý: Đưa `firmId` vào token, và mọi query đều lọc theo `firm_id` lấy từ token (không lấy từ tham số của client). Gom việc này vào một tầng repository hoặc dùng scope của ORM để không ai quên. Phòng thủ nhiều lớp bằng PostgreSQL Row Level Security: đầu mỗi transaction gọi `SELECT set_config('app.firm_id', $1, true)`, và policy so `firm_id` với `current_setting('app.firm_id')`. Viết test e2e khẳng định truy cập chéo firm trả về 404 (không phải 403, để không lộ là tài nguyên có tồn tại).

## Bài tập

1. So sánh: đo thời gian 1.000 lần `createHash('sha256')` và 10 lần `argon2.hash` với tham số mặc định. Tính xem bao lâu để thử 10 triệu mật khẩu với mỗi cách.
2. Dựng Nest app với `/auth/login`, `/auth/refresh`, `/auth/logout` và một route `GET /contracts` được bảo vệ. Refresh token đặt trong cookie như ví dụ.
3. Viết test e2e: dùng refresh token cũ sau khi đã rotate thì nhận 401, **và** token mới nhất cũng bị vô hiệu.
4. Thêm `RolesGuard` đọc metadata `@Roles('admin')` để chỉ admin của firm được xoá hợp đồng.

## Đọc thêm

- [OWASP: Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
- [OWASP: CSRF Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)
- [NestJS: Authentication](https://docs.nestjs.com/security/authentication)
- [RFC 8725: JSON Web Token Best Current Practices](https://www.rfc-editor.org/rfc/rfc8725)
- [MDN: Using HTTP cookies](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Cookies)
