## Mục tiêu

- Áp dụng đúng pattern **cache-aside**, chọn TTL và chiến lược invalidation phù hợp.
- Giải thích và xử lý **cache stampede** bằng lock, jitter và stale-while-revalidate.
- Biết kiểu dữ liệu Redis nào dùng cho việc gì, viết **rate limiter** chạy đúng khi có nhiều instance.
- Tránh các lỗi vận hành hay gặp: key không có TTL, `KEYS *`, dùng chung Redis cho cache và queue.

## Khái niệm

Cache là **bản sao** của dữ liệu, đặt ở chỗ đọc nhanh hơn. Nguồn sự thật (source of truth) vẫn là database. Mọi thiết kế cache đều phải trả lời hai câu: **dữ liệu được phép cũ tối đa bao lâu**, và **khi dữ liệu đổi thì ai xoá cache**.

Redis là in-memory key-value store. Nó chạy lệnh trên **một thread**, nên mỗi lệnh là atomic, nhưng một lệnh chậm sẽ chặn mọi client khác. Điều này giống hệt event loop của Node.

### Các pattern cache

| Pattern | Cách hoạt động | Khi nào dùng |
|---|---|---|
| **Cache-aside** | App đọc cache, miss thì đọc DB rồi ghi cache. Khi ghi DB thì xoá key. | Mặc định, phổ biến nhất |
| **Read-through** | Thư viện cache tự gọi loader khi miss | Giống cache-aside nhưng logic nằm trong lib |
| **Write-through** | Ghi DB và ghi cache trong cùng một luồng | Dữ liệu vừa ghi được đọc lại ngay |
| **Write-behind** | Ghi cache trước, flush xuống DB sau | Hiếm khi dùng, có rủi ro mất dữ liệu |

```text
Đọc:  GET key ──hit──► trả về
         └─miss─► query DB ─► SET key value EX ttl ─► trả về
Ghi:  UPDATE DB (commit) ─► DEL key
```

**Khi ghi, nên `DEL` thay vì `SET` giá trị mới.** Nếu hai request cùng ghi, thứ tự `SET` vào Redis có thể ngược thứ tự commit vào DB, và cache sẽ giữ giá trị cũ mãi mãi. `DEL` an toàn hơn vì lần đọc kế tiếp sẽ tự lấy bản mới.

### TTL và invalidation

- **Mọi key cache phải có TTL.** TTL là lưới an toàn khi bạn quên invalidate ở đâu đó.
- **Delete-on-write**: `DEL` sau khi transaction commit, không phải trước.
- **Versioned key**: thay vì xoá hàng loạt key bằng `SCAN`, bạn tăng version: `INCR contracts:list:ver:{tenantId}`, rồi key mới là `contracts:list:{tenantId}:v{ver}`. Key cũ tự hết hạn theo TTL.
- **Content-addressed key**: kết quả tóm tắt AI của một hợp đồng phụ thuộc vào nội dung file, model và prompt. Dùng key `summary:{sha256(nội dung)}:{model}:{promptVersion}` thì **không bao giờ phải invalidate**. Nội dung đổi thì hash đổi, nên key cũng đổi.
- **Cache trong RAM của từng instance (L1)**: khi có nhiều instance, mỗi instance giữ một bản riêng. Dùng Redis pub/sub để báo các instance xoá bản của mình.

Có một race condition kinh điển. Request A bị miss và đọc DB được giá trị cũ. Ngay sau đó, B ghi DB rồi `DEL`. Cuối cùng A mới `SET` giá trị cũ vào cache. Cache sẽ sai cho đến khi hết TTL. Cách giảm thiểu: dùng TTL ngắn cho dữ liệu nhạy cảm, delayed double delete (xoá lại sau vài trăm ms), hoặc dùng versioned key.

### Cache stampede (thundering herd)

Một key "nóng" (ví dụ danh sách điều khoản mẫu) hết hạn. 500 request cùng bị miss và cùng query DB. DB bị quá tải, đúng vào lúc cache đang không giúp được gì. Các cách chống:

1. **Lock (mutex)**: `SET lock:key token NX PX 5000`. Chỉ request lấy được lock mới gọi DB, các request còn lại chờ một chút rồi đọc lại cache.
2. **TTL jitter**: cộng thêm 0–10% ngẫu nhiên vào TTL, để các key được warm cùng lúc không hết hạn cùng lúc.
3. **Stale-while-revalidate**: lưu `{ value, freshUntil }` với TTL thật dài hơn `freshUntil`. Khi dữ liệu đã "stale", vẫn trả về bản cũ ngay rồi refresh ở background (kèm lock).
4. **Request coalescing trong process**: giữ một `Map<key, Promise>` để các request cùng key trong một instance dùng chung một promise.

Một vấn đề liên quan là **cache penetration**: request liên tục hỏi một ID không tồn tại, nên lần nào cũng miss. Cách xử lý là cache cả kết quả "không có" (negative caching) với TTL ngắn.

### Kiểu dữ liệu dùng trong thực tế

| Kiểu | Dùng cho | Lệnh chính |
|---|---|---|
| **String** | Cache JSON, counter, lock | `GET`, `SET ... EX/PX NX`, `INCR` |
| **Hash** | Object nhiều field, session | `HSET`, `HGETALL`, `HINCRBY` |
| **List** | Danh sách gần đây (job queue thật thì dùng BullMQ) | `LPUSH`, `LTRIM`, `LRANGE` |
| **Set** | Phần tử duy nhất: user đang mở một hợp đồng | `SADD`, `SREM`, `SMEMBERS` |
| **Sorted Set** | Xếp hạng, sliding window, lịch theo thời gian | `ZADD`, `ZRANGEBYSCORE`, `ZREMRANGEBYSCORE` |
| **Stream** | Event log bền, consumer group (BullMQ dùng cho events) | `XADD`, `XREADGROUP` |
| **Pub/Sub** | Broadcast fire-and-forget, không lưu lại | `PUBLISH`, `SUBSCRIBE` |

### Rate limiting

Khi chạy nhiều instance, bộ đếm phải nằm ở chỗ dùng chung, tức là Redis.

- **Fixed window** (`INCR` + `EXPIRE`): đơn giản, tốn rất ít bộ nhớ. Nhược điểm: ở ranh giới hai cửa sổ, client có thể gửi gấp đôi giới hạn.
- **Sliding window log** (Sorted Set): chính xác, nhưng tốn bộ nhớ tỉ lệ với số request.
- **Token bucket / sliding window counter**: là điểm cân bằng giữa hai cách trên. Đa số thư viện (`@nestjs/throttler`, `rate-limiter-flexible`) đã cài sẵn.

Các bước kiểm tra rồi ghi phải **atomic**. Dùng `MULTI` hoặc Lua script, không làm `GET` rồi mới `SET` ở phía Node.

## Ví dụ

Chuẩn bị: `docker run -d -p 6379:6379 redis:7` và `npm i ioredis`.

Cache-aside có lock chống stampede và TTL jitter. Đoạn demo gửi 100 request đồng thời vào một key vừa bị xoá:

```js
// cache.mjs
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');

let dbCalls = 0;
const db = {
  async findContract(id) {
    dbCalls++;
    await sleep(200); // giả lập query chậm
    return { id, title: 'Hợp đồng dịch vụ', status: 'signed' };
  },
};

const jitter = (sec) => sec + Math.floor(Math.random() * sec * 0.1);

// Chỉ xoá lock nếu token khớp (tránh xoá lock của request khác)
const RELEASE_LOCK = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

async function cached(key, ttlSec, loader) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const hit = await redis.get(key);
    if (hit !== null) return JSON.parse(hit);

    const lockKey = `lock:${key}`;
    const token = randomUUID();
    if ((await redis.set(lockKey, token, 'PX', 5000, 'NX')) === 'OK') {
      try {
        const value = await loader();
        await redis.set(key, JSON.stringify(value), 'EX', jitter(ttlSec));
        return value;
      } finally {
        await redis.eval(RELEASE_LOCK, 1, lockKey, token);
      }
    }
    await sleep(50 + Math.random() * 50); // người khác đang load, chờ rồi đọc lại
  }
  return loader(); // chờ quá lâu thì đọc thẳng DB, không treo request
}

await redis.del('contract:42');
await Promise.all(
  Array.from({ length: 100 }, () => cached('contract:42', 300, () => db.findContract(42))),
);
console.log(`100 request → DB bị gọi ${dbCalls} lần, TTL = ${await redis.ttl('contract:42')}s`);
await redis.quit();
```

Kết quả: `100 request → DB bị gọi 1 lần, TTL = 3xx s`. Bỏ phần lock đi thì DB bị gọi 100 lần.

Rate limiter dạng fixed window và sliding window. Đoạn này dùng `defineCommand` để đăng ký Lua script thành một method:

```js
// rate-limit.mjs
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';

const redis = new Redis();

export async function fixedWindow(userId, limit = 100, windowSec = 60) {
  const key = `rl:${userId}:${Math.floor(Date.now() / 1000 / windowSec)}`;
  const [[, count]] = await redis.multi().incr(key).expire(key, windowSec).exec();
  return { allowed: count <= limit, remaining: Math.max(0, limit - count) };
}

redis.defineCommand('slidingWindow', {
  numberOfKeys: 1,
  lua: `
local key, now, window, limit = KEYS[1], tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', key, 0, now - window)
if redis.call('ZCARD', key) >= limit then return 0 end
redis.call('ZADD', key, now, ARGV[4])
redis.call('PEXPIRE', key, window)
return 1`,
});

export async function slidingWindow(userId, limit = 10, windowMs = 60_000) {
  const ok = await redis.slidingWindow(`rl:sw:${userId}`, Date.now(), windowMs, limit, randomUUID());
  return ok === 1;
}

const results = [];
for (let i = 0; i < 7; i++) results.push((await fixedWindow('u1', 5, 60)).allowed);
console.log(results.join(',')); // true,true,true,true,true,false,false
await redis.quit();
```

ioredis tự pipeline các lệnh, nên một connection dùng chung cho cả app là đủ. Riêng connection để `SUBSCRIBE` thì phải tách riêng (`redis.duplicate()`), vì khi đang subscribe, connection đó không chạy được lệnh thường.

## Lỗi thường gặp

- **Key không có TTL.** Bộ nhớ tăng mãi. Nếu `maxmemory-policy` là `noeviction`, Redis sẽ báo lỗi ở mọi lệnh ghi.
- **Dùng chung một Redis cho cache và BullMQ.** Redis làm cache nên dùng `allkeys-lru`. BullMQ thì **bắt buộc `noeviction`**, nếu không Redis có thể evict mất job. Hãy tách thành hai instance Redis, vì `maxmemory-policy` áp dụng cho cả instance chứ không theo từng database (`SELECT 1`).
- **Chạy `KEYS *` hoặc `DEL` một key cực lớn trên production.** Lệnh này chặn Redis vài giây. Dùng `SCAN` để duyệt và `UNLINK` để xoá bất đồng bộ.
- **Key không chứa tenant/user.** Trong hệ thống legal multi-tenant, key `contract:42` dùng chung có thể làm lộ dữ liệu giữa các công ty. Luôn đưa phạm vi vào key: `t:{tenantId}:contract:42`.
- **App sập theo khi Redis chết.** Cache nên fail-open: bọc trong `try/catch` rồi fallback về DB. Đặt `commandTimeout` và giảm `maxRetriesPerRequest` (mặc định 20) cho client cache, để request không bị treo.
- **`if (cached)` với giá trị falsy.** `GET` trả về `null` khi miss. Hãy so sánh `!== null`, nếu không thì `0`, `""` hay `"false"` sẽ bị coi là miss.
- **Cache object rất lớn** (vài MB). `JSON.parse` chặn event loop, và Redis cũng chậm theo. Hãy cache phần nhỏ hơn hoặc nén lại.

## Câu hỏi phỏng vấn

**1. Khi update dữ liệu, bạn xoá cache hay ghi giá trị mới vào cache? Xoá trước hay sau khi ghi DB?**

> Gợi ý: Ưu tiên `DEL` **sau khi commit**. `SET` giá trị mới dễ gặp race giữa hai writer, vì thứ tự ghi Redis có thể khác thứ tự commit. Nếu xoá trước khi commit, một reader có thể kịp nạp lại giá trị cũ vào cache. Ngay cả xoá sau vẫn còn một race nhỏ với reader đang chậm, nên cần TTL làm lưới an toàn. Với dữ liệu quan trọng, dùng versioned key hoặc delayed double delete. Nếu cần chặt hơn nữa, có thể dùng CDC (Debezium) để invalidate từ binlog/WAL.

**2. Cache stampede là gì và bạn xử lý thế nào?**

> Gợi ý: Một key nóng hết hạn khiến rất nhiều request cùng miss và cùng đập vào DB. Có bốn cách. (1) Distributed lock `SET NX PX`: một request load, các request khác chờ rồi đọc lại. (2) Jitter TTL để tránh hết hạn đồng loạt. (3) Stale-while-revalidate hoặc probabilistic early expiration (XFetch): refresh trước khi hết hạn và trả bản cũ trong lúc refresh. (4) Coalescing trong process. Lock phải có TTL và token để tránh deadlock, đồng thời không xoá nhầm lock của request khác.

**3. Thiết kế rate limit 100 request/phút/user cho API chạy 10 instance.**

> Gợi ý: Bộ đếm đặt trong Redis. Fixed window dùng `INCR` + `EXPIRE` trong `MULTI`, rẻ nhưng cho phép burst gấp đôi ở ranh giới. Sliding window log dùng ZSET trong Lua, chính xác nhưng tốn bộ nhớ. Sliding window counter hoặc token bucket cân bằng giữa hai cách. Trả về `429` kèm `Retry-After`. Key theo user, hoặc theo API key/IP nếu chưa đăng nhập. Nếu Redis lỗi thì phải quyết định fail-open hay fail-closed: endpoint login nên fail-closed.

**4. Redis chạy single-thread, vì sao vẫn nhanh, và điều đó ảnh hưởng gì tới cách bạn dùng nó?**

> Gợi ý: Dữ liệu nằm trong RAM, cấu trúc dữ liệu tối ưu, I/O multiplexing (từ Redis 6 có thêm I/O thread cho network). Không có lock nên mỗi lệnh là atomic. Hệ quả: lệnh O(N) trên tập lớn (`KEYS`, `SMEMBERS` một set triệu phần tử, Lua script chạy lâu) sẽ chặn tất cả client. Nên dùng `SCAN`, chia nhỏ big key, giữ Lua script ngắn.

**5. Bạn cache kết quả tóm tắt hợp đồng bằng LLM như thế nào?**

> Gợi ý: Dùng key theo nội dung: `sha256(text) + model + promptVersion`. Nhờ vậy không cần invalidate, và hai khách hàng upload cùng một mẫu NDA vẫn dùng lại được kết quả (nếu chính sách bảo mật cho phép, còn không thì thêm `tenantId` vào key). TTL có thể dài vì kết quả tất định theo key. Kết hợp lock để chống stampede, vì mỗi lần gọi LLM tốn tiền và mất vài giây. Không cache dữ liệu đặc quyền luật sư–khách hàng ở nơi chia sẻ chung.

**6. Lock bằng `SET NX PX` có an toàn tuyệt đối không?**

> Gợi ý: Không. Nếu process bị GC pause hoặc chạy lâu hơn TTL, lock hết hạn và người khác lấy được, nên hai bên cùng chạy. Với cache thì chấp nhận được, vì hậu quả chỉ là thêm một query. Với tác vụ cần đúng tuyệt đối (trừ tiền, ghi trạng thái ký hợp đồng), cần fencing token hoặc ràng buộc ở DB (unique constraint, optimistic locking). Redlock vẫn đang gây tranh cãi vì phụ thuộc giả định về đồng hồ.

## Bài tập

1. Chạy `cache.mjs`, sau đó bỏ phần lock rồi so sánh số lần gọi DB. Thử thêm request coalescing bằng `Map<key, Promise>` thay cho lock và so sánh.
2. Viết `cachedSWR(key, freshSec, staleSec, loader)` theo kiểu stale-while-revalidate: khi dữ liệu stale thì trả bản cũ ngay và refresh ở background.
3. Viết middleware rate limit trả về `429`, header `Retry-After` và `RateLimit-Remaining`. Bắn tải bằng `npx autocannon -c 20 -d 10` và kiểm tra số request bị chặn.
4. Cài invalidation bằng versioned key cho endpoint `GET /tenants/:id/contracts`: tạo, sửa hoặc xoá hợp đồng thì `INCR` version.

## Đọc thêm

- [Redis: Data types](https://redis.io/docs/latest/develop/data-types/)
- [Redis: Key eviction](https://redis.io/docs/latest/develop/reference/eviction/)
- [Redis: Distributed locks](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/)
- [Redis: Scripting with Lua](https://redis.io/docs/latest/develop/programmability/eval-intro/)
- [ioredis README](https://github.com/redis/ioredis)
