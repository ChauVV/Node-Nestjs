## Goals

- Distinguish CommonJS (CJS) from ES Modules (ESM): syntax, loading, live bindings, top-level await.
- Know how Node decides whether a file is CJS or ESM.
- Use interop in both directions: importing CJS from ESM, `require()` of ESM in Node 22, `createRequire`, dynamic `import()`.
- Understand the `exports`/`imports` fields in `package.json` and the "dual package hazard" when publishing a library.

## Concepts

Node has two module systems. **CommonJS** is Node's original system (`require`, `module.exports`). **ES Modules** is the language standard (`import`, `export`), shared with browsers. New code should be written as ESM. But the ecosystem still has a lot of CJS: most NestJS projects running in production compile to CJS, and many older packages only ship CJS. A freshly scaffolded NestJS project already uses `"type": "module"` with `"module": "nodenext"`. So you need to be able to read and handle both.

| | CommonJS | ES Modules |
|---|---|---|
| Syntax | `require()` / `module.exports` | `import` / `export` |
| When it loads | Synchronously, when execution reaches the `require` line | The whole import graph is statically parsed first, then executed |
| Imported value | Gets the `module.exports` object at the time of the call | **Live binding**: a read-only reference to the original variable |
| Top-level `await` | No | Yes |
| `__dirname`, `__filename`, `require` | Available | Not available. Use `import.meta.dirname`, `import.meta.filename`, `createRequire` |
| Relative paths | Extension can be omitted (`./utils`) | Full extension required (`./utils.js`) |
| Strict mode / top-level `this` | Not strict / `module.exports` | Always strict / `undefined` |
| Importing JSON | `require('./data.json')` | `import data from './data.json' with { type: 'json' }` |

### How does Node choose between CJS and ESM?

1. `.mjs` is always ESM, `.cjs` is always CJS.
2. For `.js`, Node looks at the nearest `package.json`: `"type": "module"` means ESM, `"type": "commonjs"` or no declaration means CJS.
3. Since Node 22.7, if `"type"` is not declared and a `.js` file contains `import`/`export` syntax, Node **detects it automatically** and runs it as ESM. The trade-off is that Node has to parse the file twice and prints a `MODULE_TYPELESS_PACKAGE_JSON` warning. Don't rely on this mechanism; always declare `"type"`.

### Interop

- **ESM importing CJS**: always works. The default import receives `module.exports`. Named imports (`import { inc } from './x.cjs'`) only work when Node can statically analyze the export names, for example when the code writes `exports.inc = ...` or `module.exports = { inc }`.
- **CJS requiring ESM**: since Node 22.12, `require()` can load ESM and returns the namespace object. The condition is that the ESM graph has **no top-level await**. If it does, Node throws `ERR_REQUIRE_ASYNC_MODULE`. Before 22.12, you would hit the familiar `ERR_REQUIRE_ESM` error.
- **Dynamic `import()`** works in both systems and returns a Promise. It is the last-resort escape hatch when CJS needs to load an ESM module that has top-level await.
- **`createRequire(import.meta.url)`** creates a `require` function inside ESM. Use it when you need to load a CJS package the old way, or to use `require.resolve`.

### Caching and circular dependencies

Both systems **cache modules by resolved path**. A module runs only once, and later imports get the same instance. That is why a module that exports `new PrismaClient()` is effectively a singleton.

When there is a cycle `a → b → a`:

- CJS returns the **half-finished** `module.exports` (usually `{}`). Errors like `x is not a function` are very confusing.
- ESM uses live bindings, so accessing a binding too early throws `ReferenceError: Cannot access 'x' before initialization`. The error is clearer, but the root cause is still a cyclic module design.

### `exports` and `imports` in package.json

```json
{
  "name": "@acme/contract-utils",
  "type": "module",
  "exports": {
    ".": {
      "import": "./dist/index.js",
      "require": "./dist/index.cjs"
    },
    "./clauses": "./dist/clauses.js",
    "./package.json": "./package.json"
  },
  "imports": {
    "#db": "./src/db.js"
  }
}
```

- `exports` is the package's **public API**. Paths not listed here (for example `@acme/contract-utils/dist/internal.js`) are blocked with an `ERR_PACKAGE_PATH_NOT_EXPORTED` error. The `import`/`require` keys are **conditional exports**: Node picks the file based on how the package is being loaded.
- `imports` declares **internal** aliases, which must start with `#`. For example `import db from '#db'` instead of `../../../db.js`. No bundler or tsconfig paths needed.

**Dual package hazard**: if a package ships both a CJS and an ESM build, an app can accidentally load **both copies**. You then end up with two separate instances of state, and `instanceof` across the two copies returns `false`. Now that `require(esm)` exists, the safest approach is to publish ESM only (without top-level await), or to make the ESM build a thin wrapper that re-exports from the CJS build.

## Examples

Live binding versus copy. Create three files in the same directory:

```js
// counter.cjs
let count = 0;
function inc() {
  count++;
}
module.exports = { count, inc }; // count is copied into the object right here
```

```js
// counter.mjs
export let count = 0;
export function inc() {
  count++;
}
```

```js
// main.mjs — run: node main.mjs
import { createRequire } from 'node:module';
import * as esm from './counter.mjs';
import { inc as cjsInc } from './counter.cjs'; // named import from CJS still works

const require = createRequire(import.meta.url);
const cjs = require('./counter.cjs'); // same instance as the import above (cache)

cjs.inc();
console.log('CJS count:', cjs.count); // 0: just a copy
console.log(cjsInc === cjs.inc); // true

esm.inc();
console.log('ESM count:', esm.count); // 1: live binding

console.log(import.meta.dirname, import.meta.filename);
console.log(typeof __dirname); // 'undefined'
```

`require()` of an ESM module from CJS (Node 22.12+):

```js
// legacy.cjs — run: node legacy.cjs
const counter = require('./counter.mjs'); // returns the namespace object
counter.inc();
console.log(counter.count); // 1

// A module with top-level await must be loaded with dynamic import
// tla.mjs: export default await loadConfig();
(async () => {
  const { default: config } = await import('./tla.mjs');
  console.log(config);
})();
```

Subpath imports instead of long relative paths:

```js
// package.json: { "type": "module", "imports": { "#config": "./src/config.js" } }
import { config } from '#config';
```

## Common mistakes

- **Assigning `exports = {...}` in CJS.** `exports` is just a variable pointing at `module.exports`. Reassigning that variable exports nothing. You must use `module.exports = {...}`.
- **Forgetting the file extension in ESM.** `import './utils'` fails with `ERR_MODULE_NOT_FOUND`. TypeScript with `"module": "nodenext"` also requires you to write `./utils.js` even though the source file is `.ts`.
- **Using `__dirname` in ESM.** It doesn't exist. Use `import.meta.dirname` (Node 20.11+), see the File system and path lesson.
- **Deep imports into a package that has `exports`.** For example `require('lib/dist/internal')` is blocked. Only use the package's public paths.
- **Circular imports between services.** The code only fails when it hits `undefined`. Extract the shared part into a third module. In NestJS, this is when you find yourself reaching for `forwardRef`.
- **Mixing `"type": "module"` with tools that only understand CJS**, for example an old config file that uses `module.exports`. Rename that file to `.cjs`.

## Interview questions

**1. What is the core difference between CommonJS and ES Modules?**

> Hint: CJS loads synchronously and dynamically: `require` is an ordinary function that can be called anywhere, and the exports are an object created at runtime. ESM is static syntax: Node parses and links the entire import graph before running a single line of code. That is what gives ESM live bindings, top-level await, and tree-shaking in bundlers. ESM always runs in strict mode and has no `__dirname`/`require`. The ESM loader is asynchronous, which is why it can support top-level await.

**2. Can you `require()` an ES Module?**

> Hint: Since Node 22.12, yes (`process.features.require_module === true`), provided the ESM graph doesn't use top-level await. If it does, Node throws `ERR_REQUIRE_ASYNC_MODULE`. Older versions throw `ERR_REQUIRE_ESM`, and the only option is `await import()`. This change lets library authors publish ESM only.

**3. What is a live binding, and what practical implications does it have?**

> Hint: An ESM import is a read-only reference to a variable in the original module. When the original module changes the value, the importer sees the new value. CJS only receives the `module.exports` object, and primitives are copied at export time. Practical implications: (1) circular dependencies in ESM produce a clear TDZ error, (2) you can't reassign an imported variable (`count = 5` is a TypeError), (3) mocking modules is harder in ESM than in CJS. That is why Jest needs `jest.unstable_mockModule`, and Vitest has to hoist `vi.mock`.

**4. What is the dual package hazard? How do you publish a library that supports both CJS and ESM?**

> Hint: When a package has two builds, an app can load both through two different paths. The result is duplicated state (two caches, two singletons) and a wrong `instanceof` across the two copies. There are three approaches: (1) publish ESM only, since Node 22 can `require(esm)`; (2) make the ESM build a thin wrapper that re-exports from the CJS build, so state lives in just one place; (3) keep state outside the module, for example on `globalThis`. Always declare `exports` to control the entry points.

**5. How does Node determine whether a `.js` file is CJS or ESM?**

> Hint: Node looks for the nearest `package.json`, walking up through parent directories, and reads the `"type"` field. `"module"` means ESM, anything else means CJS. `.mjs`/`.cjs` override this rule. Node 22.7+ has syntax detection when `"type"` is missing, but it costs an extra parse and prints a warning, so production code should always declare it explicitly.

## Exercises

1. Create a cycle `a.cjs ↔ b.cjs` in which `b` calls a function from `a` as soon as it loads. Observe the error. Repeat with `a.mjs ↔ b.mjs` and compare the error messages.
2. Create an internal package `packages/contract-utils` whose `exports` has `"."` and `"./clauses"`. From the app, try to import `contract-utils/dist/internal.js` and read the error code.
3. Write a `tla.mjs` with top-level await. Try to `require()` it from a `.cjs` file, note the error code, then fix it with dynamic `import()`.
4. In a NestJS project, read `tsconfig.json` (`module`, `moduleResolution`) and a file in `dist/`. Determine whether the output is CJS or ESM, and explain why.

## Further reading

- [Node.js: Modules: ECMAScript modules](https://nodejs.org/api/esm.html)
- [Node.js: Modules: CommonJS modules (Loading ECMAScript modules using require())](https://nodejs.org/api/modules.html#loading-ecmascript-modules-using-require)
- [Node.js: Modules: Packages (exports, imports, dual package hazard)](https://nodejs.org/api/packages.html)
- [Node.js: Publishing a package](https://nodejs.org/en/learn/modules/publishing-a-package)
