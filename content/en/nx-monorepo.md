## Goals

- Understand what a frontend + backend monorepo gives you and what it costs.
- Organize an Nx workspace with `apps/` and `libs/`, read the project graph, and understand inferred tasks and plugins.
- Use caching and `nx affected` so CI only runs what's affected, and know the configuration mistakes that make the cache return wrong results.
- Share contracts, types and utils between Next.js and NestJS, and enforce module boundaries with tags.
- Understand TS project references vs path aliases, build a separate Docker image per app, and compare Nx, Turborepo and pnpm workspaces.

## Concepts

The Architecting large NestJS apps lesson touched on monorepos at the Nest CLI level. This lesson goes deep into Nx with a workspace containing Next.js (web), NestJS (api, worker) and shared libs, exactly the kind of project the End-to-end type-safe APIs and Type-safe RPC with tRPC and oRPC lessons need: Zod schemas or contracts live in **one** place and both sides import them.

### Why a monorepo for FE + BE

- **Atomic changes**: change a schema, fix the API and update the frontend in one PR. CI type-checks both sides at once, so breaking changes show up before merging.
- **Sharing without publishing**: the `@acme/contracts` lib is usable immediately, no version bump and `npm publish`.
- **One toolset**: the same lint, format, test and CI for every project.

The cost: slow CI without caching and affected; access control is hard to split by team; tangled dependencies grow easily without boundary rules. Nx solves the first two with the **project graph** and the last one with **module boundaries**.

### Workspace layout

- `apps/`: things that get deployed (web, api, worker). Apps are thin, mostly composing libs.
- `libs/`: shared code, split by **scope** (web, api, shared) and **type**: `feature` (use cases, screens), `data-access` (DB or API calls), `ui` (components), `util` (pure functions), `contracts` (schemas, types).
- New Nx workspaces (since Nx 20) use the "TS solution setup": each project is a pnpm/npm workspaces package with its own `package.json`, named like `@acme/contracts`. `apps/`, `libs/` or `packages/` folders are just conventions declared in `pnpm-workspace.yaml`.

### The project graph

Nx analyzes `import`s in source and dependencies in `package.json` to build a graph: `web` depends on `contracts`, `api` depends on `contracts` and `api-data-access`... `nx graph` opens the graph in the browser. Everything else builds on this graph: task order (build libs before apps), the set of affected projects, and boundary checks.

### Inferred tasks and plugins

Nx doesn't make you declare targets by hand. Plugins in `nx.json` read your existing config files and generate tasks: a `next.config.ts` yields `build`, `dev`; a Nest app's `webpack.config.js` yields `build`, `serve`; `eslint.config.mjs` yields `lint`; `vitest.config.ts` yields `test`; `tsconfig.lib.json` yields `typecheck`. `targetDefaults` sets shared defaults (cache, `dependsOn`), while each project's `package.json` (the `nx` key) or `project.json` overrides when needed. To see what a task actually runs: `nx show project api`.

### Caching and nx affected

Before running a task, Nx computes a **hash** from its inputs: the project's source files (per `namedInputs`), the outputs of dependency projects, declared environment variables, the runtime version. If the hash is already in the cache (local or remote), Nx replays the logs and restores the outputs instead of running. A remote cache (Nx Cloud or self-hosted) lets CI and dev machines share results.

The cache is only correct if inputs are declared correctly. The classic mistakes:

- **Environment variables missing from inputs.** `NEXT_PUBLIC_API_URL` is embedded in the bundle at build time. Without declaring `{ "env": "NEXT_PUBLIC_API_URL" }`, the staging build gets the production build back from the cache.
- **Wrong `outputs`**: the cache "hits" but doesn't restore the build folder, and the next Docker step copies an empty directory.
- **Non-hermetic tasks**: tests that hit a real DB or network get cached as "pass" even though the environment changed.

`nx affected -t lint test build` compares `base..head` (usually the last green commit on main, obtained with the `nrwl/nx-set-shas` action), finds projects with changed files, then propagates through the graph to every project depending on them. Changing `libs/contracts` makes `web`, `api` and `worker` all affected, which is exactly what you want. CI needs `fetch-depth: 0` to have the git history.

### Shared libraries

| Lib | Contains | Must not contain |
|---|---|---|
| `contracts` | Zod schemas, oRPC/ts-rest contracts, inferred types | `@nestjs/*`, React, Drizzle, `process.env` |
| `shared/util` | Pure functions: money, dates, slugs | I/O, frameworks |
| `api/data-access` | Repositories, Drizzle schema | Anything the frontend imports |
| `web/ui` | React components | Server code |

Shared libs must be **isomorphic**: runnable both in the browser and in Node. The most common mistake is a `contracts` lib importing a helper file that reads `process.env.DATABASE_URL`, and that value (or even the `pg` driver) gets pulled into the Next.js bundle. For server-only code on the Next.js side, add `import 'server-only'` so the build fails if a Client Component imports it by mistake.

### Module boundaries with tags

Each project has tags, for example `scope:web`, `scope:api`, `scope:shared`, `type:feature`, `type:util`. The ESLint rule `@nx/enforce-module-boundaries` checks every import against `depConstraints`: a `scope:web` project may only import `scope:web` or `scope:shared` libs; `type:util` may only import `type:util`; `bannedExternalImports` forbids shared libs from importing `@nestjs/*` or `drizzle-orm`. The rule also blocks circular imports and relative imports across projects. When AI generates code, this rule is the cheapest safety net: imports that cross boundaries are blocked at lint time, without reviewers having to remember the architecture.

### TS project references and path aliases

- **Path aliases** (the old "integrated" workspace style): `tsconfig.base.json` has `paths: { "@acme/contracts": ["libs/contracts/src/index.ts"] }`. Simple, but TypeScript treats the whole repo as one big program (slow in large repos), and every other tool (Vitest, Jest, webpack) needs the same alias configuration.
- **Workspaces + project references** (the default since Nx 20): the app declares `"@acme/contracts": "workspace:*"` in `package.json`, the package manager creates symlinks, each `tsconfig.json` has `references` to the projects it depends on, and `tsc -b` builds incrementally. `nx sync` updates `references` from the project graph automatically; CI runs `nx sync:check` to catch drift. The lib's `exports` field uses a custom condition (for example `@acme/source`) pointing to `src/index.ts`, so the IDE and tests read source directly without building the lib first.

### Building and Docker per app

Each app gets its own image containing only what it needs:

- **Next.js**: `output: 'standalone'` produces a `.next/standalone` folder with `server.js` and exactly the `node_modules` that are used. In a monorepo, set `outputFileTracingRoot` to the workspace root so Next can find the libs.
- **NestJS**: webpack (the `@nx/webpack` plugin) bundles the app and workspace libs into `main.js`. The `prune` target (made of `@nx/js`'s `prune-lockfile` and `copy-workspace-modules`) produces a `package.json` and lockfile with only the app's production dependencies, plus `workspace_modules/` for libs that weren't bundled.
- In CI, only build images for affected apps, tagged with the commit SHA.

### Nx, Turborepo or pnpm workspaces

| | pnpm workspaces | Turborepo | Nx |
|---|---|---|---|
| Package linking | Yes | Relies on workspaces | Relies on workspaces (or path aliases) |
| Graph-ordered tasks | `pnpm -r --filter` | Yes, declared in `turbo.json` | Yes, mostly inferred from plugins |
| Local/remote cache | No | Yes | Yes |
| Affected | `--filter "...[origin/main]"` | `--affected` | `nx affected`, also understands source imports |
| Module boundaries | No | Not built in | Tags + ESLint rule |
| Generators, framework plugins | No | Few | Many (Next, Nest, React, Vite...) |
| Complexity | Lowest | Low | Higher, more concepts |

A few packages and one team: pnpm workspaces is enough. Fast tasks and caching with few concepts: Turborepo. Many apps, many teams, architecture rules and generators: Nx.

## Examples

Create the workspace and projects:

```bash
# Create a TS solution setup workspace with pnpm
npx create-nx-workspace@latest acme --preset=ts --pm=pnpm
cd acme
npx nx add @nx/next && npx nx add @nx/nest
npx nx g @nx/next:app apps/web
npx nx g @nx/nest:app apps/api
npx nx g @nx/js:lib libs/contracts --bundler=tsc --unitTestRunner=vitest
npx nx graph                    # view the dependency graph
npx nx show project api         # view the inferred targets
```

```text
acme/
  apps/
    web/          Next.js         tags: scope:web, type:app
    api/          NestJS          tags: scope:api, type:app
    worker/       NestJS (queue)  tags: scope:api, type:app
  libs/
    contracts/    Zod schemas     tags: scope:shared, type:contracts
    shared/util/  pure functions  tags: scope:shared, type:util
    api/data-access/ Drizzle      tags: scope:api, type:data-access
    web/ui/       React components tags: scope:web, type:ui
  nx.json  pnpm-workspace.yaml  tsconfig.base.json  eslint.config.mjs
```

`nx.json`: plugins that generate tasks, shared inputs, and defaults for `build`:

```json
{
  "$schema": "./node_modules/nx/schemas/nx-schema.json",
  "namedInputs": {
    "default": ["{projectRoot}/**/*", "sharedGlobals"],
    "production": ["default", "!{projectRoot}/**/*.spec.ts", "!{projectRoot}/vitest.config.*"],
    "sharedGlobals": ["{workspaceRoot}/.github/workflows/ci.yml"]
  },
  "plugins": [
    { "plugin": "@nx/js/typescript", "options": { "typecheck": { "targetName": "typecheck" }, "build": { "targetName": "build" } } },
    { "plugin": "@nx/next/plugin", "options": { "buildTargetName": "build", "devTargetName": "dev" } },
    { "plugin": "@nx/webpack/plugin", "options": { "buildTargetName": "build", "serveTargetName": "serve" } },
    { "plugin": "@nx/eslint/plugin", "options": { "targetName": "lint" } },
    { "plugin": "@nx/vitest", "options": { "testTargetName": "test" } }
  ],
  "targetDefaults": {
    "build": {
      "dependsOn": ["^build"],
      "inputs": ["production", "^production", { "env": "NEXT_PUBLIC_API_URL" }],
      "cache": true
    }
  }
}
```

The `contracts` lib's `package.json`: tags for Nx, and `exports` with a custom condition to read source during development. Apps use it via `"@acme/contracts": "workspace:*"`:

```json
{
  "name": "@acme/contracts",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "exports": {
    ".": {
      "@acme/source": "./src/index.ts",
      "types": "./dist/index.d.ts",
      "import": "./dist/index.js",
      "default": "./dist/index.js"
    }
  },
  "dependencies": { "zod": "^4.6.0" },
  "nx": { "tags": ["scope:shared", "type:contracts"] }
}
```

Boundary rules:

```js
// eslint.config.mjs
import nx from '@nx/eslint-plugin';

export default [
  ...nx.configs['flat/base'],
  ...nx.configs['flat/typescript'],
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      '@nx/enforce-module-boundaries': ['error', {
        enforceBuildableLibDependency: true,
        depConstraints: [
          { sourceTag: 'scope:shared', onlyDependOnLibsWithTags: ['scope:shared'],
            bannedExternalImports: ['@nestjs/*', 'drizzle-orm*', 'pg', 'react', 'next*'] },
          { sourceTag: 'scope:web', onlyDependOnLibsWithTags: ['scope:web', 'scope:shared'],
            bannedExternalImports: ['@nestjs/*', 'drizzle-orm*', 'pg'] },
          { sourceTag: 'scope:api', onlyDependOnLibsWithTags: ['scope:api', 'scope:shared'] },
          { sourceTag: 'type:util', onlyDependOnLibsWithTags: ['type:util'] },
          { sourceTag: 'type:contracts', onlyDependOnLibsWithTags: ['type:contracts', 'type:util'] },
        ],
      }],
    },
  },
];
```

CI only runs what's affected:

```yaml
# .github/workflows/ci.yml
name: CI
on: [pull_request]
jobs:
  main:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }         # affected needs git history
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: pnpm }
      - run: pnpm install --frozen-lockfile
      - uses: nrwl/nx-set-shas@v4        # NX_BASE = last green commit on main
      - run: pnpm nx sync:check          # project references match the project graph
      - run: pnpm nx affected -t lint typecheck test build
```

The API image, built after running `nx run api:prune` (the build context is `apps/api`):

```dockerfile
# apps/api/Dockerfile
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY dist .
RUN corepack enable && pnpm install --prod --frozen-lockfile
USER node
CMD ["node", "main.js"]
```

The web image uses `output: 'standalone'`, with the workspace root as the build context:

```dockerfile
# apps/web/Dockerfile
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY apps/web/.next/standalone ./
COPY apps/web/.next/static ./apps/web/.next/static
COPY apps/web/public ./apps/web/public
USER node
CMD ["node", "apps/web/server.js"]
```

## Common mistakes

- **The `contracts` lib importing server code** (Drizzle, `@nestjs/common`, `process.env`). The Next.js bundle bloats, environment variables leak, or the build breaks. Set `bannedExternalImports` for the `scope:shared` tag.
- **Environment variables that affect the build but aren't in `inputs`.** The cache returns a build with another environment's API URL. Declare `{ "env": "..." }` for every variable embedded at build time.
- **Shallow CI checkout** (`fetch-depth: 1`) or no `nx-set-shas`. `nx affected` can't find the base, or compares against the wrong commit and misses projects.
- **Relative imports across projects** (`../../../libs/contracts/src/x`). They bypass the lib's `exports`, break boundaries, and the graph may not see the dependency. Always import by package name.
- **Disabling the module boundary rule with `eslint-disable`** when AI-generated code violates it. Fix the architecture (move the code into a lib with the right scope) instead of disabling the rule.
- **One Dockerfile that builds the whole repo** and copies all of `node_modules`. The image is several GB and contains devDependencies and other apps' code. Use `prune` for Nest and `standalone` for Next.
- **Forgetting to run `nx sync`** after adding a dependency between two projects. `tsc -b` fails confusingly in CI because `references` is missing the new project.
- **Updating Nx by hand, with mismatched versions across `@nx/*` packages.** Use `nx migrate latest` then `nx migrate --run-migrations`. Pin versions and use the lockfile: build tool packages have been hit by supply-chain attacks, with malicious versions running install scripts to steal secrets.

## Interview questions

**1. Why put Next.js and NestJS in the same monorepo? What does it cost?**

> Hint: Atomic changes (schema, API, UI in one PR, CI type-checking both sides), sharing contracts and utils without publishing, one toolset. The cost: slow CI without caching/affected, tangled dependencies without boundary rules, access control that's hard to split by team, and deploying in step makes it easy to forget version skew. Nx reduces the cost with the project graph, caching, affected and module boundaries.

**2. How do `nx affected` and caching work? What makes the cache wrong?**

> Hint: Affected compares `base..head`, finds projects with changed files, then propagates through the graph to dependent projects. The cache hashes the inputs (files per `namedInputs`, dependency outputs, declared env, runtime); on a hit it replays logs and restores outputs. It goes wrong when: env that affects the build isn't in the inputs, `outputs` are under-declared, tasks aren't hermetic (DB, network, time). A remote cache needs read-only tokens for untrusted PRs.

**3. How do you enforce boundaries between frontend, backend and shared libs?**

> Hint: Tag by scope and type, configure `@nx/enforce-module-boundaries` with `depConstraints` (`onlyDependOnLibsWithTags`) and `bannedExternalImports` (shared libs can't import `@nestjs/*`, Drizzle, React). The rule runs in lint in CI. Add `server-only` for server-only code in Next.js. Shared libs must be isomorphic and must not read `process.env`.

**4. How do path aliases in `tsconfig.base.json` differ from TS project references?**

> Hint: Path aliases: one big TS program, simple, but slow in large repos and every tool needs the alias configuration. Project references + workspaces: each project is a package with its own `tsconfig` and `references`, `tsc -b` builds incrementally, the package manager creates symlinks, and other tools understand it via standard Node resolution. Nx keeps `references` in sync with the graph via `nx sync`, and a custom condition in `exports` lets you read source during development.

**5. Nx, Turborepo or pnpm workspaces: how do you choose?**

> Hint: pnpm workspaces only links packages and runs commands by filter, enough for small repos. Turborepo adds a task graph and local/remote caching with few concepts. Nx adds inferred tasks from plugins, affected based on real imports, tag-based boundary rules, and generators for Next/Nest; worth it with many apps and many teams. You can start with pnpm workspaces and add Nx later, since Nx works on top of existing workspaces.

## Exercises

1. Create the workspace from the example, move the schemas from the End-to-end type-safe APIs lesson into `libs/contracts`, and use them in `apps/api` and `apps/web`. Run `nx graph` and take a screenshot of the graph.
2. Add the boundary rules, then deliberately import `drizzle-orm` in `libs/contracts` and import `apps/api` from `apps/web`. Record the error messages.
3. With caching on, run `nx build web` twice with different `NEXT_PUBLIC_API_URL` values, before and after declaring the env in `inputs`. Explain the results.
4. Set up the CI from the example, open a PR that only changes `libs/web/ui` and check that `api` isn't built. Then change `libs/contracts` and look at the list of affected projects.
5. Build both Docker images and compare their sizes with `prune`/`standalone` versus copying the whole repo.

## Further reading

- [Nx: Mental model](https://nx.dev/docs/concepts/mental-model)
- [Nx: Inferred tasks](https://nx.dev/docs/concepts/inferred-tasks)
- [Nx: How caching works](https://nx.dev/docs/concepts/how-caching-works)
- [Nx: Affected](https://nx.dev/docs/features/ci-features/affected)
- [Nx: Enforce module boundaries](https://nx.dev/docs/features/enforce-module-boundaries)
- [Nx: TypeScript project linking](https://nx.dev/docs/concepts/typescript-project-linking)
- [Nx: Deploying Node projects](https://nx.dev/docs/kb/deploying-node-projects)
- [Next.js: output standalone](https://nextjs.org/docs/app/api-reference/config/next-config-js/output)
- [Turborepo](https://turborepo.com/docs)
- [pnpm workspaces](https://pnpm.io/workspaces)
