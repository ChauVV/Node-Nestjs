## Goals

- Understand `process.env`: where its values come from, why they are always strings, and the traps that come with it.
- Load `.env` files with Node's built-in features (`--env-file`, `--env-file-if-exists`, `process.loadEnvFile`, `util.parseEnv`), without the `dotenv` package.
- Gather config into a single module: convert types, validate, and **fail fast** at startup.
- Manage secrets properly, and read command-line arguments for scripts with `util.parseArgs`.

## Concepts

### process.env

`process.env` is an object holding the process's environment variables. A child process **inherits** a copy of its parent's environment: the shell, `npm run`, Docker and Kubernetes all pass config down this way. A few properties that easily cause bugs:

- Values are **always strings**. Assigning `process.env.RETRIES = 3` stores `'3'`. Assigning `undefined` stores the string `'undefined'`. Use `delete` to remove a variable.
- A variable that doesn't exist returns `undefined`, while one set to empty (`FOO=`) returns `''`. These two cases usually need different handling.
- `'false'` and `'0'` are both non-empty strings, so they are **truthy**. `Boolean(process.env.FEATURE_OCR)` is almost always `true`.
- On Windows, variable names are case-insensitive. On Linux/macOS they are case-sensitive.

Setting variables at launch: `PORT=4000 node app.mjs` (bash/zsh), `$env:PORT=4000; node app.mjs` (PowerShell), `docker run -e PORT=4000`, or the `env:` block in a Kubernetes manifest.

### NODE_ENV is just a convention

Node core does **not** read `NODE_ENV`. It is an ecosystem convention: Express, template engines and many libraries switch on optimizations (template caching, hiding stack traces) when `NODE_ENV=production`, and `npm install` skips `devDependencies`. Set `NODE_ENV=production` in **every** deployed environment, staging included. To tell staging and production apart, use a separate variable such as `APP_ENV`. Don't set `NODE_ENV=staging`, because libraries will treat it as "not production" and run in dev mode.

### Config separated from code (12-factor)

Config is everything that **differs between deploys**: database URL, API keys, port, feature flags, log level. Under the 12-factor principles, config lives in environment variables, not in code. That way a single build (a single Docker image) runs in dev, staging and production, differing only in env. A simple test: if the repo went public right now, would any credentials leak?

Things that **don't** change between environments (route names, business constants, DI wiring) can stay in code. Don't push everything out to env.

### .env files and built-in support in Node

During development, typing a dozen variables on the command line is tedious, so we keep them in a `.env` file. Since Node 20.6 you no longer need the `dotenv` package:

| Method | If the file is missing | Notes |
|---|---|---|
| `node --env-file=.env app.mjs` | Error, the process exits | Can be repeated, later files override earlier ones |
| `node --env-file-if-exists=.env.local app.mjs` | Ignored | Good for an optional per-developer override file |
| `process.loadEnvFile(path)` | Throws `ENOENT` | Called from code, reads `./.env` relative to cwd by default |
| `util.parseEnv(text)` | Doesn't read files | Only parses a string into an object, doesn't touch `process.env` |

Precedence rule: variables **already in the environment** (set from the shell, Docker, K8s) always win over values from the file. That way you can still override when needed, for example `PORT=5000 node --env-file=.env app.mjs`.

Supported syntax: `KEY=value`, comments with `#`, quoted values, multi-line values inside quotes, and a leading `export` keyword is ignored. Node's parser does **not** substitute variables like `${HOST}`: the string is kept as is.

### A single config module

Reading `process.env` all over the codebase leads to three problems: nobody knows which variables the app needs, every place converts types its own way, and a missing variable only shows up when the code reaches that exact line (sometimes at 3 a.m.). The standard approach:

- **One** config file is the only place that reads `process.env`. The rest of the app imports an already-typed config object.
- Convert types and validate **once** at startup: numbers, booleans, enums, URLs, lists.
- **Fail fast**: if something is missing or wrong, stop immediately and list every error at once, before opening a port or picking up jobs.
- Non-sensitive variables get sensible defaults. Secrets are **required** and never have a default.

In real projects you can use `zod` or `envalid` to declare a schema. NestJS has `@nestjs/config` with a `validate` option for exactly this purpose (see the Configuration with ConfigModule and environment validation lesson).

### Secrets

- `.env` goes in `.gitignore`. Commit a `.env.example` file with only the variable names (and non-sensitive sample values) so newcomers know what to set.
- Production: inject secrets from a secret manager (Vault, AWS Secrets Manager, K8s Secrets, GitHub Actions secrets). Don't `COPY .env` into a Docker image, and don't write secrets with `ENV` in a Dockerfile, because anyone with the image can read them (see the Dockerizing Node.js applications lesson).
- Never log `process.env` or the whole config object. Redact secrets before logging.
- Environment variables are passed down to **every child process**, and can be captured by error-reporting tools or crash dumps. For highly sensitive secrets, consider mounting them as files and reading them at startup.
- Variables prefixed with `VITE_` or `NEXT_PUBLIC_` are embedded into the frontend bundle, visible to anyone (see the AI integration lesson).

### Command-line arguments with util.parseArgs

For scripts (migrations, reindexing, data imports), part of the config comes from command-line arguments. `util.parseArgs` (stable since Node 20) parses `process.argv` without `commander` or `yargs`: it supports long/short flags, booleans, default values, positionals, and errors on unknown flags (`strict` is on by default). The usual precedence: **flag > environment variable > default value**.

## Examples

The traps of `process.env`:

```js
// env-basics.mjs — run: PORT=4000 FEATURE_OCR=false node env-basics.mjs
console.log(typeof process.env.PORT); // 'string': always a string
console.log(process.env.PORT + 1); // '40001', not 4001
console.log(Boolean(process.env.FEATURE_OCR)); // true (!) because 'false' is a non-empty string
console.log(process.env.FEATURE_OCR === 'true'); // false: you have to compare strings

process.env.RETRIES = 3;
console.log(typeof process.env.RETRIES); // 'string': whatever you assign is coerced to a string
process.env.TOKEN = undefined;
console.log(process.env.TOKEN === 'undefined'); // true: it became the string 'undefined'
delete process.env.TOKEN; // the right way to remove a variable
console.log('TOKEN' in process.env); // false

console.log(Number(''), Number('3000abc'), parseInt('3000abc', 10)); // 0 NaN 3000
```

A `.env` file for development, and the ways to load it:

```dotenv
# .env — for development only. DO NOT commit: add it to .gitignore
PORT=3000
LOG_LEVEL=debug
DATABASE_URL=postgres://app:dev-password@localhost:5432/contracts
JWT_SECRET=dev-only-secret-change-me
FEATURE_OCR=false
CORS_ORIGINS=http://localhost:5173,http://localhost:3001
```

```bash
node --env-file=.env app.mjs                                  # load .env
node --env-file=.env --env-file-if-exists=.env.local app.mjs  # .env.local (if present) overrides .env
PORT=5000 node --env-file=.env app.mjs                        # the shell variable beats the file: PORT is 5000
node --watch --env-file=.env app.mjs                          # during development: restart on code changes
```

A config module: type conversion, validation, fail fast, and redacting secrets for logging:

```js
// config.mjs — the ONLY place in the app that reads process.env
const env = process.env;
const errors = [];

function required(name) {
  const value = env[name]?.trim();
  if (!value) errors.push(`${name} is required`);
  return value;
}

function int(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[name] ?? String(fallback);
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    errors.push(`${name} must be an integer in [${min}, ${max}], got '${raw}'`);
  }
  return n;
}

function bool(name, fallback) {
  const raw = (env[name] ?? String(fallback)).toLowerCase();
  if (!['true', 'false', '1', '0'].includes(raw)) errors.push(`${name} must be true/false, got '${raw}'`);
  return raw === 'true' || raw === '1';
}

function oneOf(name, allowed, fallback) {
  const raw = env[name] ?? fallback;
  if (!allowed.includes(raw)) errors.push(`${name} must be one of ${allowed.join(', ')}, got '${raw}'`);
  return raw;
}

function url(name) {
  const raw = required(name);
  if (raw && !URL.canParse(raw)) errors.push(`${name} is not a valid URL`);
  return raw;
}

export const config = Object.freeze({
  port: int('PORT', 3000, { min: 1, max: 65535 }),
  logLevel: oneOf('LOG_LEVEL', ['debug', 'info', 'warn', 'error'], 'info'),
  databaseUrl: url('DATABASE_URL'),
  jwtSecret: required('JWT_SECRET'), // secret: required, NO default value
  ocrEnabled: bool('FEATURE_OCR', false),
  corsOrigins: (env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
});

// Fail fast: stop right at startup and list every error at once
if (errors.length > 0) throw new Error(`Invalid config:\n- ${errors.join('\n- ')}`);

// A safe version for logging: hide the secret and the password in the URL
export function redactedConfig() {
  const db = new URL(config.databaseUrl);
  if (db.password) db.password = '***';
  return { ...config, databaseUrl: db.href, jwtSecret: '***' };
}
```

```js
// app.mjs — run: node --env-file=.env app.mjs
import { config, redactedConfig } from './config.mjs';

console.log(redactedConfig()); // databaseUrl: 'postgres://app:***@localhost:5432/contracts', jwtSecret: '***'
console.log(typeof config.port, config.ocrEnabled, config.corsOrigins.length); // number false 2
```

Run `PORT=abc FEATURE_OCR=yes node --env-file=.env app.mjs`: the app stops immediately and prints both errors, `PORT must be an integer...` and `FEATURE_OCR must be true/false...`, instead of running halfway and then breaking. Drop `--env-file` and you get `DATABASE_URL is required`.

The import-order trap when calling `process.loadEnvFile()` in ESM. Imported modules **finish running before** the body of the current module, so the `loadEnvFile` line below runs too late:

```js
// main.mjs — WRONG: config.mjs already read process.env BEFORE .env was loaded
import { config } from './config.mjs';
process.loadEnvFile();
```

The fix: use `--env-file`, or move the loading into its own module and import it **first**:

```js
// load-env.mjs
try {
  process.loadEnvFile(); // reads ./.env relative to cwd, doesn't override existing variables
} catch (err) {
  if (err.code !== 'ENOENT') throw err; // production has no .env file: skip
}

// main.mjs — modules run in import order
import './load-env.mjs';
import { config } from './config.mjs';
```

A script with command-line arguments using `util.parseArgs`:

```js
// reindex.mjs — run: node reindex.mjs --tenant acme --dry-run HD-001 HD-002
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  options: {
    tenant: { type: 'string', short: 't' },
    limit: { type: 'string', default: process.env.REINDEX_LIMIT ?? '500' }, // flag > env > default
    'dry-run': { type: 'boolean', default: false },
  },
  allowPositionals: true, // non-flag arguments: a list of contract IDs
});

if (!values.tenant) {
  console.error('Missing --tenant');
  process.exit(2);
}

console.log({ tenant: values.tenant, limit: Number(values.limit), dryRun: values['dry-run'], docIds: positionals });
// { tenant: 'acme', limit: 500, dryRun: true, docIds: [ 'HD-001', 'HD-002' ] }
// node reindex.mjs --tenat acme  → TypeError [ERR_PARSE_ARGS_UNKNOWN_OPTION]: Unknown option '--tenat'
```

## Common mistakes

- **`if (process.env.FEATURE_X)` with the value `'false'`.** Always truthy. Parse it through the config module.
- **Reading `process.env` all over the codebase.** Nobody knows which variables the app needs, and a missing variable only shows up at runtime.
- **Giving secrets a default value** (`process.env.JWT_SECRET || 'secret'`). If production forgets to set the variable, it still runs "normally", with a secret anyone can guess.
- **Committing `.env`, or baking secrets into a Docker image.** Git history and image layers keep the secret forever, even if a later commit deletes it. Once leaked, rotate it immediately.
- **Logging all of `process.env` or the whole config object** while debugging, and that log then gets shipped to a centralized logging system.
- **`NODE_ENV=staging` or `NODE_ENV=test` on a server.** Libraries run in dev mode. Use a separate variable to tell environments apart.
- **Expecting `${VAR}` in `.env` to be substituted.** Node's parser keeps the string as is. If you need to combine values, do it in the config module.
- **Calling `process.loadEnvFile()` after the `import` statements** in ESM, when the imported modules have already read the env.

## Interview questions

**1. Why should config live in environment variables? What are the downsides?**

> Hint: Per 12-factor: config is separated from code, one artifact runs in every environment, no credentials get committed, and every platform (Docker, K8s, PaaS, CI) supports it. Downsides: everything is a string with no schema, so you must validate yourself; it leaks easily through logs, crash reports, `/proc/<pid>/environ` and child processes; it doesn't suit large structured config (use a mounted config file or a config service then); changing a value usually requires restarting the process. Secrets should come from a secret manager and be injected as env vars or files.

**2. What is `NODE_ENV`? Should you set `NODE_ENV=staging`?**

> Hint: `NODE_ENV` isn't a Node core feature but an ecosystem convention. Express, template engines and many libraries change behavior when `NODE_ENV=production`: caching templates, hiding stack traces, turning off dev warnings. `npm install` also skips `devDependencies`, which easily causes surprises in the build step. Set `production` in every deployed environment so staging behaves as close to production as possible, and tell environments apart with `APP_ENV` or a separate variable.

**3. How does Node 22 load `.env` without `dotenv`? What is the precedence?**

> Hint: `--env-file` (a missing file is an error), `--env-file-if-exists` (missing is ignored), `process.loadEnvFile()` in code, and `util.parseEnv()` if you only need parsing. Variables already in the environment always win over the file. With several `--env-file` flags, later files override earlier ones. The parser doesn't substitute `${VAR}` (that's what `dotenv-expand` does). `--env-file` also applies a `NODE_OPTIONS` declared in the file, while `loadEnvFile` doesn't, because the process has already started by then. In ESM, `loadEnvFile` called in a module body runs after every `import`.

**4. How would you design the config module for a production service? Why is failing fast better than using defaults?**

> Hint: A single module reads env, converts types and validates against a schema (zod, envalid, `@nestjs/config`), and exports a frozen, typed object. If anything is missing or wrong, it throws right at startup and lists all the errors. The process crashes before taking traffic, so the deploy (rolling update, readiness probe) stops and the old version keeps serving. If it silently falls back to defaults, the service "works" but wrongly: it connects to the wrong DB, uses a weak secret, has a feature turned off, and the error only surfaces once users are affected. Secrets never have defaults.

**5. How should secrets be stored and delivered to the app? What do you do when one leaks?**

> Hint: Store them in a secret manager (Vault, AWS Secrets Manager, GCP Secret Manager, K8s Secrets with at-rest encryption), with per-service permissions and an audit log. Inject them at runtime via env or a mounted file; don't commit them, don't bake them into images, don't log them. Enable secret scanning (gitleaks, GitHub push protection). When one leaks: **rotate immediately** (create a new secret, deploy, revoke the old one). Deleting the commit is not enough, because git history and existing clones still have it. Design for zero-downtime rotation, for example by accepting both the old and the new key for a period of time.

## Exercises

1. Extend `config.mjs`: add `REQUEST_TIMEOUT_MS` (integer, default 30000), `OPENAI_API_KEY` (required only when `FEATURE_AI=true`) and `TRUSTED_PROXIES` (a list of IPs). Write `node:test` tests for each invalid case.
2. Rewrite `config.mjs` with `zod` (`z.coerce.number()`, `z.enum()`, `z.string().url()`). Compare the error messages with the hand-written version.
3. Write `check-env.mjs`: use `util.parseEnv` to read `.env.example`, compare it with `.env` and `process.env`, print missing and extra variables, and exit with code 1 if anything is missing. Run it in CI.
4. Add the script `"dev": "node --watch --env-file=.env --env-file-if-exists=.env.local src/server.mjs"` to `package.json`. Verify that `.env.local` can override `.env`, while variables set from the shell beat both.
5. Write a script `import-contracts.mjs --file data.csv --tenant acme [--dry-run] [--batch-size 100]` with `util.parseArgs`, including `--help` and a clear error when a required argument is missing.
6. Find every place that reads `process.env` in your NestJS project. Move the ones outside the config module to use `ConfigService`.

## Further reading

- [Node.js: process.env](https://nodejs.org/api/process.html#processenv)
- [Node.js CLI: --env-file](https://nodejs.org/api/cli.html#--env-filefile)
- [Node.js: process.loadEnvFile](https://nodejs.org/api/process.html#processloadenvfilepath)
- [Node.js: util.parseEnv](https://nodejs.org/api/util.html#utilparseenvcontent)
- [Node.js: util.parseArgs](https://nodejs.org/api/util.html#utilparseargsconfig)
- [The Twelve-Factor App: Config](https://12factor.net/config)
