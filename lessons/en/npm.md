## Goals

- Read and understand a service's `package.json`: scripts, the kinds of dependencies, `engines`, `overrides`.
- Understand semver and read ranges like `^` and `~` correctly, especially for `0.x` versions.
- Understand what problem the lockfile solves, and when to use `npm install` versus `npm ci`.
- Know how to diagnose the dependency tree and reduce supply chain attack risk.

## Concepts

### package.json

```json
{
  "name": "contract-api",
  "version": "1.4.0",
  "private": true,
  "type": "module",
  "engines": { "node": ">=22.12" },
  "scripts": {
    "dev": "node --watch src/server.js",
    "start": "node src/server.js",
    "lint": "eslint .",
    "test": "node --test",
    "pretest": "npm run lint"
  },
  "dependencies": { "pdf-lib": "^1.17.1" },
  "devDependencies": { "eslint": "^9.0.0" },
  "overrides": { "semver": "^7.5.2" }
}
```

| Field | Meaning |
|---|---|
| `dependencies` | Needed at runtime in production. |
| `devDependencies` | Only needed for development, building, and testing. `npm ci --omit=dev` skips this group. |
| `peerDependencies` | For libraries/plugins: "I run alongside the version of X that your app has already installed." For example, a NestJS module declares `@nestjs/common` as a peer so it doesn't pull in a second copy. npm 7+ installs peers automatically. If they conflict, npm reports an `ERESOLVE` error. |
| `optionalDependencies` | If installation fails, it is skipped and the whole install doesn't break. |
| `engines` | Supported Node versions. npm only warns, unless you enable `engine-strict=true` in `.npmrc`. |
| `private: true` | Prevents accidentally running `npm publish` and pushing internal code to the public registry. |
| `overrides` | Forces a version for a transitive dependency. Often used to patch a CVE when the parent library hasn't released a new version yet. |
| `type`, `exports`, `imports` | See the CommonJS and ES Modules lesson. |

### Semver

A version has the form `MAJOR.MINOR.PATCH`. MAJOR is a breaking change, MINOR adds features, PATCH fixes bugs.

| Range | Matches | Does not match |
|---|---|---|
| `1.4.2` | exactly `1.4.2` | `1.4.3` |
| `~1.4.2` | `>=1.4.2 <1.5.0` | `1.5.0` |
| `^1.4.2` | `>=1.4.2 <2.0.0` | `2.0.0` |
| `^0.4.2` | `>=0.4.2 <0.5.0` | `0.5.0` |
| `^0.0.4` | only `0.0.4` | `0.0.5` |
| `^1.4.2` with a prerelease | | `1.5.0-beta.1` |

The rule for `^`: **keep the first non-zero number from the left unchanged**. With `0.x`, every MINOR bump is treated as breaking. A prerelease only matches when the range also names a prerelease on the same `MAJOR.MINOR.PATCH` tuple.

Semver is the author's **promise**, not a guarantee. A patch release can still break your app. That is why you need a lockfile.

### Lockfile

`package-lock.json` records the **entire dependency tree**, including transitive dependencies. Each package has an exact version, a `resolved` URL, and an `integrity` hash (sha512). As a result, dev machines, CI, and production install the same tree, and npm rejects tampered tarballs.

| | `npm install` | `npm ci` |
|---|---|---|
| Source | `package.json` + lockfile | Lockfile only, and the lockfile must match `package.json` |
| Modifies the lockfile? | Possibly | Never. A mismatch fails immediately |
| `node_modules` | Updated incrementally | Deleted and reinstalled from scratch |
| Use when | Development, adding or removing packages | CI, Docker builds, deployment |

Always commit the lockfile, even for libraries. Consumers of a library don't use its lockfile, but the library's own CI needs it.

### Hoisting and phantom dependencies

npm "flattens" (hoists) the dependency tree into the root `node_modules`. As a consequence, your code can `import 'pako'` and it works even though `pako` isn't in `package.json`, simply because `pdf-lib` pulled it in. This is called a **phantom dependency**. When `pdf-lib` drops `pako`, your app breaks. pnpm uses a strict symlink layout, which prevents this problem.

### Scripts

- `npm run <name>`. `npm test` and `npm start` have shorthands.
- `node_modules/.bin` is added to `PATH`, so `"lint": "eslint ."` works without `npx`.
- `pre<name>`/`post<name>` automatically run before/after the `<name>` script.
- Pass extra arguments after `--`: `npm test -- --test-only`.
- Node 22 has `node --run <name>`. It starts faster than `npm run` because it doesn't have to load npm, but it **does not run** `pre`/`post` scripts.
- The `preinstall`/`postinstall` lifecycle scripts of **every package in the tree** run arbitrary code when you install. This is the most common supply chain attack vector.

## Examples

Initialize a project and add dependencies:

```bash
mkdir contract-api && cd contract-api
npm init -y
npm pkg set type=module
npm pkg set private=true --json
npm install pdf-lib            # writes "^1.17.1" into dependencies
npm install -D semver          # devDependencies
npm install -E zod             # --save-exact: writes the exact installed version, no ^
```

See who pulled a package into the tree:

```bash
npm explain @pdf-lib/standard-fonts
# @pdf-lib/standard-fonts@1.0.0
# node_modules/@pdf-lib/standard-fonts
#   @pdf-lib/standard-fonts@"^1.0.0" from pdf-lib@1.17.1
#   node_modules/pdf-lib
#     pdf-lib@"^1.17.1" from the root project
```

Check which versions a range matches using the `semver` CLI (installed above):

```bash
npx semver -r "^0.4.2" 0.4.1 0.4.2 0.4.9 0.5.0 1.0.0
# 0.4.2
# 0.4.9
```

Everyday commands:

```bash
npm outdated                 # Current / Wanted (within the range) / Latest
npm update pdf-lib           # upgrade within the range, update the lockfile
npm ls --all                 # print the whole tree
npm audit --omit=dev         # only care about vulnerabilities in production dependencies
npm ci --omit=dev            # install for the production image
```

Patch a transitive dependency with `overrides`, either globally or only under a specific parent package:

```json
{
  "overrides": {
    "semver": "^7.5.2",
    "pdf-lib": { "pako": "1.0.11" }
  }
}
```

After editing, run `npm install` and then `npm ls semver` to make sure the whole tree uses the new version.

## Common mistakes

- **Not committing the lockfile**, or deleting it to "fix an install error". Doing so silently upgrades hundreds of transitive packages at once.
- **Using `npm install` in CI/Dockerfiles.** Builds are not reproducible. Use `npm ci`.
- **Putting a package needed at runtime in `devDependencies`.** It works locally, but production installs with `--omit=dev` and crashes. Conversely, keeping `typescript` or `@types/*` in `dependencies` bloats the image.
- **Thinking `^0.4.2` allows `0.5.0`.** It doesn't. With `0.x`, MINOR is the breaking change.
- **Using `--force` or `--legacy-peer-deps` to get past `ERESOLVE` and then forgetting about it.** You are now running with a version pair the authors said is incompatible.
- **Mixing package managers.** If the repo has both `package-lock.json` and `pnpm-lock.yaml`, everyone installs a different tree.
- **Phantom dependencies**: importing a package that isn't declared in `package.json`.

## Interview questions

**1. What is the difference between `^1.2.3`, `~1.2.3`, and `^0.2.3`?**

> Hint: `^1.2.3` is `>=1.2.3 <2.0.0`, allowing minor and patch updates. `~1.2.3` is `>=1.2.3 <1.3.0`, allowing patch updates only. `^0.2.3` is `>=0.2.3 <0.3.0`, because `^` keeps the first non-zero number unchanged. A range only determines which versions are **allowed**. The version that is **actually installed** is decided by the lockfile.

**2. How do `npm install` and `npm ci` differ? Why do you need a lockfile?**

> Hint: A range in `package.json` allows many versions, so two installs at different times can produce different trees. The lockfile records the version, source, and hash of every node in the tree. `npm ci` installs exactly according to the lockfile, deletes the old `node_modules`, and fails if the lockfile doesn't match `package.json`. That makes it deterministic and well suited to CI/Docker. `npm install` may update the lockfile and should only be used during development.

**3. A transitive dependency has a CVE and the parent library hasn't released a fix. What do you do?**

> Hint: (1) Run `npm explain <pkg>` to see how it enters the tree. (2) Assess whether the vulnerable code path is actually reachable, and whether it's in prod or only in dev. (3) If the parent library has a newer release, prefer upgrading the parent. (4) If not, use `overrides` to force the patched version, preferably within the same major. Run the full test suite, then verify with `npm ls`. (5) Document why the override exists and open an issue/PR upstream, so it can be removed later.

**4. `dependencies`, `devDependencies`, and `peerDependencies`: when writing a library shared across several NestJS services, where do you declare `@nestjs/common`?**

> Hint: Declare it in `peerDependencies` with a wide range (for example `^11 || ^12`), and also add it to `devDependencies` for testing. If you put it in `dependencies`, the app can end up with two copies of `@nestjs/common`: decorators and DI tokens get out of sync, and `instanceof` gives wrong answers. For an app (not a library), everything needed at runtime goes in `dependencies`.

**5. How do you reduce supply chain attack risk?**

> Hint: Commit the lockfile and use `npm ci` (which verifies integrity). Review lockfile diffs in PRs. Run `npm audit` in CI. Consider `--ignore-scripts` (but it breaks native packages like `bcrypt` and `sharp`, so you need to re-enable scripts selectively). Use Renovate/Dependabot with a delay before adopting newly published versions. Keep the number of dependencies down. Use an internal registry proxy. Enable 2FA and provenance when publishing. Incidents like `event-stream` (2018) and the wave of popular packages whose maintainer accounts were hijacked in 2025 all went through exactly these paths.

## Exercises

1. Create a project and install `pdf-lib`. Open `package-lock.json`, find the `node_modules/pdf-lib` entry, and explain the `version`, `resolved`, and `integrity` fields.
2. Manually change the `pdf-lib` version in `package.json` to `^1.16.0` without updating the lockfile. Run `npm ci` and read the error message.
3. Use `npx semver -r` to re-check the whole range table above, adding the cases `~0.4.2` and `1.x`.
4. In your NestJS project, run `npm ls --all` to find a package that appears in the tree with two different versions. Use `npm explain` to explain why.
5. Add a `"pretest"` script, then compare `npm test` with `node --run test`.

## Further reading

- [npm Docs: package.json](https://docs.npmjs.com/cli/v10/configuring-npm/package-json)
- [npm Docs: package-lock.json](https://docs.npmjs.com/cli/v10/configuring-npm/package-lock-json)
- [npm Docs: npm ci](https://docs.npmjs.com/cli/v10/commands/npm-ci)
- [npm Docs: scripts](https://docs.npmjs.com/cli/v10/using-npm/scripts)
- [Semantic Versioning 2.0.0](https://semver.org/)
- [Node.js CLI: --run](https://nodejs.org/api/cli.html#--run)
