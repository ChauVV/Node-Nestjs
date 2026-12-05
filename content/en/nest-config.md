## Goals

- Use `@nestjs/config` to load `.env` and read configuration through `ConfigService` instead of scattering `process.env` all over the code.
- Validate environment variables at startup with zod (or Joi) so the app **fails fast** when configuration is missing or wrong.
- Split configuration into namespaces with `registerAs`, and inject them with types via `ConfigType`.
- Get a fully typed `ConfigService` (`ConfigService<Env, true>` and `{ infer: true }`).
- Organize configuration per environment and manage secrets properly.

## Concepts

The Node.js course's Environment variables and configuration lesson already covered `process.env`, `--env-file`, 12-factor and a single config module. This lesson is the "Nest way" of the same idea: configuration becomes a **provider**, validated once at bootstrap, then injected wherever it's needed like any other dependency.

### ConfigModule.forRoot

`ConfigModule.forRoot()` reads the `.env` file (using dotenv), merges it with `process.env`, validates it, then registers `ConfigService`. Commonly used options:

| Option | Meaning |
|---|---|
| `isGlobal: true` | No need to import `ConfigModule` in every feature module. Configuration is one of the few places where `@Global` makes sense |
| `envFilePath` | One or more files. When a variable is in several files, **the earlier file wins** |
| `ignoreEnvFile: true` | Don't read files, only use `process.env` (common in production) |
| `validationSchema` | A Standard Schema-compliant schema (zod, Valibot, ArkType) or Joi 18+ |
| `validate` | A hand-written function: receives the env object, returns the validated object, throws to block startup |
| `load` | An array of configuration factories (usually created with `registerAs`) |
| `cache: true` | Cache values read from `process.env`, because accessing `process.env` is fairly slow |
| `expandVariables: true` | Allows `${VAR}` inside `.env` |

Precedence: variables **already present** in the environment (set by the shell, Docker, Kubernetes) win over values in the `.env` file. That way the same image runs in every environment, differing only in the variables passed in. The `override: true` option reverses this rule, but you rarely need it.

### Validating at startup

With `validationSchema` or `validate`, a configuration error stops the app right inside `NestFactory.create()`, before the port is opened, and lists **all** invalid variables at once. That's fail fast: a broken deployment never receives traffic, the readiness probe doesn't pass, and the old version keeps serving. The schema also does two more things: it fills in defaults and **coerces types**. `ConfigService.get('PORT')` returns the number produced by the schema, while `process.env.PORT` is always a string.

With zod, be careful with booleans: `z.coerce.boolean()` uses `Boolean(value)`, so the string `"false"` becomes `true`. Use `z.stringbool()` (zod 4), which understands `"true"/"false"/"1"/"0"/"yes"/"no"`.

### Namespaces with registerAs

A flat `.env` file with 40 variables is hard to read. `registerAs('database', () => ({...}))` groups related variables into a named object. There are two ways to read it:

1. Inject the whole namespace: `@Inject(databaseConfig.KEY) db: ConfigType<typeof databaseConfig>`. The type is inferred from the factory, no need to declare it again.
2. Read it through `ConfigService` with a dotted path: `config.get('database.url')`.

The `registerAs` factory runs **after** validation, so by then `process.env` already holds the defaults (as strings). `databaseConfig.asProvider()` returns a ready-made `{ imports, useFactory, inject }` that you can pass straight into another module's `forRootAsync()`.

### A typed ConfigService

By default `ConfigService` returns `any` or `T | undefined`. Pass generics so TypeScript checks keys and infers types:

- `ConfigService<Env>`: only accepts keys that exist in `Env`.
- `get('PORT', { infer: true })`: infers the type from `Env` (including nested paths like `'database.url'`).
- The second generic `true` (`ConfigService<Env, true>`): asserts that validation happened, so `undefined` is removed from the return type.
- `getOrThrow('KEY')`: throws if the value is `undefined`. Useful when you don't have a schema.

### Using configuration in other modules

Modules like database, JWT or Redis need configuration at **initialization** time. Don't write `JwtModule.register({ secret: process.env.JWT_SECRET })`: that expression runs when the file is loaded, possibly before `.env` has been read, and it bypasses validation. Use the async variant: `JwtModule.registerAsync({ inject: [ConfigService], useFactory: (config) => ({...}) })`. Nest only calls the factory once `ConfigService` is ready. In `main.ts`, get the service with `app.get(ConfigService)`.

### Per-environment configuration and secrets

- Dev: `envFilePath: ['.env.local', '.env']`; `.env.local` holds each person's own values and is in `.gitignore`.
- Test: `.env.test`, or pass variables directly in the test command; e2e tests can use `ignoreEnvFile: true` so the dev machine doesn't leak in.
- Production: `ignoreEnvFile: true`. Variables come from the orchestrator (a Kubernetes Secret, an ECS task definition, the deploy platform's variables).
- Don't commit `.env`. Commit a `.env.example` listing every variable with fake values, so newcomers know what to set.
- Secrets live in a secret manager (AWS Secrets Manager, GCP Secret Manager, Vault, Doppler). If you need to read them at startup, `load` accepts async factories.
- Don't log the whole configuration object, and never give a secret a default value.

## Examples

Install: `npm i @nestjs/config zod`. The `.env` file for development:

```dotenv
# .env — for development only, do NOT commit
NODE_ENV=development
PORT=3000
DATABASE_URL=postgres://app:secret@localhost:5432/contracts
JWT_SECRET=dev-only-secret-dev-only-secret-123
CORS_ORIGINS=http://localhost:5173, https://admin.example.com
FEATURE_E_SIGN=false
```

The schema is the single source of truth for every environment variable:

```ts
// src/config/env.schema.ts
import { z } from 'zod';

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'), // a secret: no default
  CORS_ORIGINS: z
    .string()
    .default('')
    .transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean)), // → string[]
  FEATURE_E_SIGN: z.stringbool().default(false), // do NOT use z.coerce.boolean()
});

export type Env = z.infer<typeof envSchema>;
```

```ts
// src/config/database.config.ts
import { registerAs } from '@nestjs/config';

// Runs after envSchema has validated, so the variables below are guaranteed to exist
export const databaseConfig = registerAs('database', () => ({
  url: process.env.DATABASE_URL!,
  poolMax: Number(process.env.DB_POOL_MAX),
  ssl: process.env.NODE_ENV === 'production',
}));
```

```ts
// src/app.module.ts
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { databaseConfig } from './config/database.config.js';
import { envSchema, type Env } from './config/env.schema.js';
import { ContractsModule } from './contracts/contracts.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      envFilePath: ['.env.local', '.env'], // the earlier file wins
      ignoreEnvFile: process.env.NODE_ENV === 'production',
      validationSchema: envSchema,
      load: [databaseConfig],
    }),
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        secret: config.get('JWT_SECRET', { infer: true }),
        signOptions: { expiresIn: '15m' },
      }),
    }),
    ContractsModule,
  ],
})
export class AppModule {}
```

Reading configuration in a service, both ways:

```ts
// src/contracts/contracts.service.ts
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService, type ConfigType } from '@nestjs/config';
import { databaseConfig } from '../config/database.config.js';
import type { Env } from '../config/env.schema.js';

@Injectable()
export class ContractsService {
  private readonly logger = new Logger(ContractsService.name);

  constructor(
    private readonly config: ConfigService<Env, true>,
    @Inject(databaseConfig.KEY) private readonly db: ConfigType<typeof databaseConfig>,
  ) {}

  canSignOnline(): boolean {
    return this.config.get('FEATURE_E_SIGN', { infer: true }); // a boolean, not "false"
  }

  describePool() {
    this.logger.log(`pool of at most ${this.db.poolMax} connections, ssl=${this.db.ssl}`); // don't log db.url
  }
}
```

```ts
// src/main.ts
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module.js';
import type { Env } from './config/env.schema.js';

const app = await NestFactory.create(AppModule);
const config = app.get<ConfigService<Env, true>>(ConfigService);
app.enableCors({ origin: config.get('CORS_ORIGINS', { infer: true }) }); // string[] after the transform
await app.listen(config.get('PORT', { infer: true })); // number
```

When the configuration is wrong, the app stops immediately and lists every error:

```bash
JWT_SECRET=short DATABASE_URL=mysql://localhost/db node dist/main.js
# Error: Config validation error: DATABASE_URL: Invalid URL
# JWT_SECRET: JWT_SECRET must be at least 32 characters
echo $?   # 1: the process exits before listening

PORT=5000 node dist/main.js   # a variable already in the environment beats PORT in .env
```

The schema is plain code, so it can be tested without spinning up the app:

```ts
// src/config/env.schema.spec.ts
import { envSchema } from './env.schema.js';

const base = { DATABASE_URL: 'postgres://u:p@localhost:5432/db', JWT_SECRET: 'x'.repeat(32) };

it('coerces types and fills in defaults', () => {
  const env = envSchema.parse({ ...base, FEATURE_E_SIGN: 'false', CORS_ORIGINS: 'a.com, b.com' });
  expect(env.PORT).toBe(3000);
  expect(env.FEATURE_E_SIGN).toBe(false);
  expect(env.CORS_ORIGINS).toEqual(['a.com', 'b.com']);
});

it('rejects a secret that is too short', () => {
  expect(envSchema.safeParse({ ...base, JWT_SECRET: 'short' }).success).toBe(false);
});
```

## Common mistakes

- **Reading `process.env.X` at the top level of a file** or inside a synchronous `Module.register({...})`. The expression runs at import time, possibly before `.env` is loaded, and skips validation. Use `forRootAsync`/`registerAsync` with `inject: [ConfigService]`.
- **`z.coerce.boolean()` for feature flags.** `"false"` becomes `true`, and the feature gets switched on in production. Use `z.stringbool()`.
- **Comparing `process.env.PORT === 3000`.** `process.env` only holds strings. Read the coerced value through `ConfigService`.
- **Giving a secret a default value** (`JWT_SECRET ?? 'secret'`). If the variable is missing in production, the app still runs with a secret everybody knows. Secrets must be required.
- **Committing `.env`**, or copying `.env` into the Docker image. The secret then lives forever in the git history and in every image layer.
- **Thinking a later `envFilePath` entry overrides an earlier one.** It's the opposite: the first file in the array wins, and variables already in the environment beat every file.
- **A `ConfigService` without generics**, then mistyping a key (`'JWT_SECRT'`) and getting `undefined` at runtime. Use `ConfigService<Env, true>` with `{ infer: true }`.
- **Logging the whole configuration object** at startup "to make debugging easier", leaking connection strings and secrets into the logging system.

## Interview questions

**1. Why validate environment variables at startup instead of checking them when they're used?**

> Hint: Fail fast. Configuration errors surface right at deployment, before the app receives traffic: the process exits with a non-zero code, the readiness probe fails, the rolling update stops, and the old version keeps serving. If you check at use time, the error only appears when a request hits that code path, possibly days later. The schema also lists every error at once, coerces types, fills in defaults, and serves as living documentation of the variables the app needs.

**2. What's the difference between `ConfigService.get('PORT')` and `process.env.PORT`?**

> Hint: `process.env` is always a string (or `undefined`) and doesn't go through the schema. `ConfigService` returns values that went through `validationSchema`/`validate`, so they're already coerced (numbers, booleans, arrays) and have defaults. It can also read configuration from `load` (namespaces), has a cache, and can be replaced with a mock in tests. With `ConfigService<Env, true>` and `{ infer: true }`, TypeScript knows the exact type of each key.

**3. When do you use `registerAs`? How do you inject namespaced config?**

> Hint: When you want to group related variables (database, redis, mail) into structured objects, split them by feature, or compute derived values (`ssl` based on `NODE_ENV`). Register it via `load` or `ConfigModule.forFeature()`. Inject it with `@Inject(databaseConfig.KEY) db: ConfigType<typeof databaseConfig>`, with the type inferred from the factory. `databaseConfig.asProvider()` can be passed straight into another module's `forRootAsync()`.

**4. A third-party module needs a secret at initialization. How do you pass the configuration in?**

> Hint: Use the async variant (`forRootAsync`, `registerAsync`) with `inject: [ConfigService]` and `useFactory`. Nest only calls the factory once `ConfigService` is ready (env loaded and validated). Don't use `register({ secret: process.env.X })`, because that expression runs when the file is imported, possibly before `.env` has been read, and it bypasses validation.

**5. How do you manage configuration and secrets for dev, staging and production?**

> Hint: One image for every environment, with configuration coming from environment variables (12-factor). Dev uses `.env`/`.env.local` (gitignored), and a committed `.env.example`. Staging and production use `ignoreEnvFile: true`, with variables injected by the orchestrator and secrets coming from a secret manager (Kubernetes Secrets, AWS Secrets Manager, Vault), with access control and rotation. The same schema validates everywhere. Don't log secrets, don't give secrets defaults, and don't bake secrets into images or frontend bundles.

## Exercises

1. Add `REDIS_URL` (required in production, optional in development) using zod's `superRefine` based on `NODE_ENV`. Test both cases.
2. Rewrite `databaseConfig` so it only reads validated variables (hint: parse a sub-schema inside the factory), then use `databaseConfig.asProvider()` for `TypeOrmModule.forRootAsync()` or a module of your own.
3. Write an e2e test that builds the app with `ConfigModule.forRoot({ ignoreEnvFile: true, ... })` and fake environment variables (`vi.stubEnv`). Prove that the app doesn't start when `JWT_SECRET` is missing.
4. Port the schema to Joi (`validationSchema: Joi.object({...})`). Compare the error messages and the type safety with the zod version.
5. Find every place that reads `process.env` in your project. Move them all to `ConfigService` or namespaced config, except the schema file.

## Further reading

- [NestJS: Configuration](https://docs.nestjs.com/techniques/configuration)
- [Zod: Coercion and stringbool](https://zod.dev/api#coercion)
- [Standard Schema](https://standardschema.dev/)
- [The Twelve-Factor App: Config](https://12factor.net/config)
- [OWASP: Secrets Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html)
