## Goals

- Apply the **cache-aside** pattern correctly, and choose an appropriate TTL and invalidation strategy.
- Explain and handle **cache stampedes** with locks, jitter, and stale-while-revalidate.
- Know which Redis data type to use for what, and write a **rate limiter** that works correctly across multiple instances.
- Avoid common operational mistakes: keys without a TTL, `KEYS *`, sharing one Redis between cache and queue.

## Concepts

A cache is a **copy** of data, kept somewhere faster to read. The source of truth is still the database. Every cache design must answer two questions: **how stale is the data allowed to be**, and **who deletes the cache when the data changes**.

Redis is an in-memory key-value store. It executes commands on **a single thread**, so each command is atomic, but one slow command blocks every other client. This is exactly like Node's event loop.

### Cache patterns

| Pattern | How it works | When to use |
|---|---|---|
| **Cache-aside** | The app reads the cache; on a miss it reads the DB and writes the cache. On a DB write, it deletes the key. | The default, most common |
| **Read-through** | The cache library calls a loader itself on a miss | Like cache-aside, but the logic lives in the library |
| **Write-through** | Write to the DB and the cache in the same flow | Data that is read back right after being written |
| **Write-behind** | Write to the cache first, flush to the DB later | Rarely used, risks data loss |

```text
Read:  GET key ──hit──► return
          └─miss─► query DB ─► SET key value EX ttl ─► return
Write: UPDATE DB (commit) ─► DEL key
```

**On write, `DEL` rather than `SET` the new value.** If two requests write at the same time, the order of their `SET`s into Redis can be the reverse of their commit order in the DB, and the cache will hold the stale value forever. `DEL` is safer because the next read will fetch the fresh version itself.

### TTL and invalidation

- **Every cache key must have a TTL.** The TTL is a safety net for when you forget to invalidate somewhere.
- **Delete-on-write**: `DEL` after the transaction commits, not before.
- **Versioned keys**: instead of mass-deleting keys with `SCAN`, bump a version: `INCR contracts:list:ver:{tenantId}`, and the new key is `contracts:list:{tenantId}:v{ver}`. Old keys expire on their own via their TTL.
- **Content-addressed keys**: the AI summary of a contract depends on the file content, the model, and the prompt. With the key `summary:{sha256(content)}:{model}:{promptVersion}` you **never have to invalidate**. When the content changes, the hash changes, so the key changes too.
- **Per-instance in-memory cache (L1)**: with multiple instances, each instance keeps its own copy. Use Redis pub/sub to tell the instances to delete their copies.

There's a classic race condition. Request A misses and reads the old value from the DB. Right after that, B writes to the DB and then `DEL`s. Only then does A `SET` the old value into the cache. The cache stays wrong until the TTL expires. Mitigations: use short TTLs for sensitive data, delayed double delete (delete again after a few hundred ms), or versioned keys.

### Cache stampede (thundering herd)

A "hot" key (for example the list of template clauses) expires. 500 requests miss at the same time and all query the DB. The DB is overloaded, exactly when the cache can't help. Countermeasures:

1. **Lock (mutex)**: `SET lock:key token NX PX 5000`. Only the request that gets the lock calls the DB; the others wait a bit and then read the cache again.
2. **TTL jitter**: add a random 0–10% to the TTL, so keys warmed at the same time don't expire at the same time.
3. **Stale-while-revalidate**: store `{ value, freshUntil }` with a real TTL longer than `freshUntil`. Once the data is "stale", still return the old copy immediately and refresh in the background (with a lock).
4. **In-process request coalescing**: keep a `Map<key, Promise>` so requests for the same key within one instance share a single promise.

A related problem is **cache penetration**: requests keep asking for an ID that doesn't exist, so every one of them misses. The fix is to cache the "not found" result too (negative caching) with a short TTL.

### Data types used in practice

| Type | Used for | Main commands |
|---|---|---|
| **String** | JSON cache, counters, locks | `GET`, `SET ... EX/PX NX`, `INCR` |
| **Hash** | Objects with many fields, sessions | `HSET`, `HGETALL`, `HINCRBY` |
| **List** | Recent-items lists (for a real job queue use BullMQ) | `LPUSH`, `LTRIM`, `LRANGE` |
| **Set** | Unique members: users currently viewing a contract | `SADD`, `SREM`, `SMEMBERS` |
| **Sorted Set** | Rankings, sliding windows, time-based schedules | `ZADD`, `ZRANGEBYSCORE`, `ZREMRANGEBYSCORE` |
| **Stream** | Durable event log, consumer groups (BullMQ uses it for events) | `XADD`, `XREADGROUP` |
| **Pub/Sub** | Fire-and-forget broadcast, nothing is stored | `PUBLISH`, `SUBSCRIBE` |

### Rate limiting

When running multiple instances, the counter must live somewhere shared, which means Redis.

- **Fixed window** (`INCR` + `EXPIRE`): simple and uses very little memory. Drawback: at the boundary between two windows, a client can send double the limit.
- **Sliding window log** (Sorted Set): accurate, but memory grows in proportion to the number of requests.
- **Token bucket / sliding window counter**: a balance between the two approaches above. Most libraries (`@nestjs/throttler`, `rate-limiter-flexible`) already implement it.

The check-then-write steps must be **atomic**. Use `MULTI` or a Lua script; don't do a `GET` and then a `SET` from the Node side.

## Examples

Setup: `docker run -d -p 6379:6379 redis:7` and `npm i ioredis`.

Cache-aside with a lock against stampedes and TTL jitter. The demo fires 100 concurrent requests at a key that has just been deleted:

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
    await sleep(200); // simulate a slow query
    return { id, title: 'Service contract', status: 'signed' };
  },
};

const jitter = (sec) => sec + Math.floor(Math.random() * sec * 0.1);

// Only delete the lock if the token matches (avoid deleting another request's lock)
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
    await sleep(50 + Math.random() * 50); // someone else is loading, wait and read again
  }
  return loader(); // if we've waited too long, read the DB directly rather than hang the request
}

await redis.del('contract:42');
await Promise.all(
  Array.from({ length: 100 }, () => cached('contract:42', 300, () => db.findContract(42))),
);
console.log(`100 requests → DB calls: ${dbCalls}, TTL = ${await redis.ttl('contract:42')}s`);
await redis.quit();
```

Result: `100 requests → DB calls: 1, TTL = 3xx s`. Remove the lock and the DB gets called 100 times.

Fixed window and sliding window rate limiters. This snippet uses `defineCommand` to register a Lua script as a method:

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

ioredis pipelines commands automatically, so one shared connection for the whole app is enough. The connection used for `SUBSCRIBE`, however, must be separate (`redis.duplicate()`), because while subscribed, that connection can't run regular commands.

## Common mistakes

- **Keys without a TTL.** Memory grows forever. If `maxmemory-policy` is `noeviction`, Redis will return errors on every write command.
- **Sharing one Redis between the cache and BullMQ.** A Redis used as a cache should use `allkeys-lru`. BullMQ **requires `noeviction`**, otherwise Redis may evict jobs. Split them into two Redis instances, because `maxmemory-policy` applies to the whole instance, not per database (`SELECT 1`).
- **Running `KEYS *` or `DEL` on a huge key in production.** These commands block Redis for seconds. Use `SCAN` to iterate and `UNLINK` to delete asynchronously.
- **Keys that don't include the tenant/user.** In a multi-tenant legal system, a shared `contract:42` key can leak data between companies. Always put the scope in the key: `t:{tenantId}:contract:42`.
- **The app going down when Redis dies.** A cache should fail open: wrap it in `try/catch` and fall back to the DB. Set `commandTimeout` and lower `maxRetriesPerRequest` (20 by default) on the cache client, so requests don't hang.
- **`if (cached)` with falsy values.** `GET` returns `null` on a miss. Compare with `!== null`, otherwise `0`, `""`, or `"false"` will be treated as a miss.
- **Caching very large objects** (several MB). `JSON.parse` blocks the event loop, and Redis slows down too. Cache smaller pieces or compress them.

## Interview questions

**1. When you update data, do you delete the cache or write the new value into it? Delete before or after writing to the DB?**

> Hint: Prefer `DEL` **after the commit**. `SET`ting the new value is prone to races between two writers, because the order of Redis writes can differ from the commit order. If you delete before committing, a reader may manage to reload the old value into the cache. Even deleting afterwards leaves a small race with a slow reader, so you need a TTL as a safety net. For important data, use versioned keys or delayed double delete. If you need it even tighter, you can use CDC (Debezium) to invalidate from the binlog/WAL.

**2. What is a cache stampede and how do you handle it?**

> Hint: A hot key expires, causing a large number of requests to miss at once and all hit the DB. There are four approaches. (1) A distributed lock with `SET NX PX`: one request loads, the others wait and read again. (2) TTL jitter to avoid mass expiry. (3) Stale-while-revalidate or probabilistic early expiration (XFetch): refresh before expiry and return the old copy while refreshing. (4) In-process coalescing. The lock must have a TTL and a token to avoid deadlocks, and so you don't accidentally delete another request's lock.

**3. Design a rate limit of 100 requests/minute/user for an API running on 10 instances.**

> Hint: The counter lives in Redis. A fixed window uses `INCR` + `EXPIRE` inside `MULTI`; it's cheap but allows a double-size burst at the boundary. A sliding window log uses a ZSET in Lua; it's accurate but memory-hungry. A sliding window counter or token bucket balances the two. Return `429` with `Retry-After`. Key by user, or by API key/IP if not logged in. If Redis fails, you have to decide between fail-open and fail-closed: the login endpoint should fail closed.

**4. Redis is single-threaded, so why is it still fast, and how does that affect the way you use it?**

> Hint: Data lives in RAM, the data structures are optimized, and it uses I/O multiplexing (since Redis 6 there are also I/O threads for networking). There are no locks, so each command is atomic. Consequence: O(N) commands on large collections (`KEYS`, `SMEMBERS` on a million-member set, long-running Lua scripts) block every client. Use `SCAN`, split big keys, keep Lua scripts short.

**5. How do you cache LLM-generated contract summaries?**

> Hint: Use a content-based key: `sha256(text) + model + promptVersion`. That way there's no need to invalidate, and two customers uploading the same NDA template can still reuse the result (if the privacy policy allows it; otherwise add `tenantId` to the key). The TTL can be long because the result is deterministic per key. Combine it with a lock against stampedes, since every LLM call costs money and takes several seconds. Don't cache attorney–client privileged data in a shared location.

**6. Is a lock using `SET NX PX` absolutely safe?**

> Hint: No. If the process hits a GC pause or runs longer than the TTL, the lock expires and someone else acquires it, so both run at once. For caching this is acceptable, since the consequence is just one extra query. For operations that must be strictly correct (deducting money, writing a contract's signing status), you need a fencing token or a DB-level constraint (unique constraint, optimistic locking). Redlock remains controversial because it relies on assumptions about clocks.

## Exercises

1. Run `cache.mjs`, then remove the lock and compare the number of DB calls. Also try request coalescing with a `Map<key, Promise>` instead of the lock and compare.
2. Write `cachedSWR(key, freshSec, staleSec, loader)` in the stale-while-revalidate style: when the data is stale, return the old copy immediately and refresh in the background.
3. Write a rate limit middleware that returns `429` with `Retry-After` and `RateLimit-Remaining` headers. Load test it with `npx autocannon -c 20 -d 10` and check how many requests are blocked.
4. Implement versioned-key invalidation for the `GET /tenants/:id/contracts` endpoint: creating, updating, or deleting a contract `INCR`s the version.

## Further reading

- [Redis: Data types](https://redis.io/docs/latest/develop/data-types/)
- [Redis: Key eviction](https://redis.io/docs/latest/develop/reference/eviction/)
- [Redis: Distributed locks](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/)
- [Redis: Scripting with Lua](https://redis.io/docs/latest/develop/programmability/eval-intro/)
- [ioredis README](https://github.com/redis/ioredis)
