## Mục tiêu

- Phân biệt CommonJS (CJS) và ES Modules (ESM): cú pháp, cách load, live binding, top-level await.
- Biết Node quyết định một file là CJS hay ESM dựa vào đâu.
- Dùng được interop hai chiều: import CJS từ ESM, `require()` ESM trong Node 22, `createRequire`, dynamic `import()`.
- Hiểu field `exports`/`imports` trong `package.json` và "dual package hazard" khi publish thư viện.

## Khái niệm

Node có hai hệ module. **CommonJS** là hệ gốc của Node (`require`, `module.exports`). **ES Modules** là chuẩn của ngôn ngữ (`import`, `export`), dùng chung với trình duyệt. Code mới nên viết ESM. Nhưng hệ sinh thái vẫn còn rất nhiều CJS: phần lớn project NestJS đang chạy production compile ra CJS, nhiều package cũ chỉ có CJS. Scaffold NestJS mới thì đã dùng `"type": "module"` với `"module": "nodenext"`. Vì vậy bạn cần đọc và xử lý được cả hai.

| | CommonJS | ES Modules |
|---|---|---|
| Cú pháp | `require()` / `module.exports` | `import` / `export` |
| Thời điểm load | Đồng bộ, khi chạy tới dòng `require` | Parse tĩnh toàn bộ đồ thị import trước, rồi mới chạy |
| Giá trị import | Lấy object `module.exports` tại thời điểm gọi | **Live binding**: tham chiếu chỉ-đọc tới biến gốc |
| Top-level `await` | Không | Có |
| `__dirname`, `__filename`, `require` | Có sẵn | Không có. Dùng `import.meta.dirname`, `import.meta.filename`, `createRequire` |
| Đường dẫn tương đối | Có thể bỏ đuôi (`./utils`) | Bắt buộc ghi đủ đuôi (`./utils.js`) |
| Strict mode / `this` ở top-level | Không strict / `module.exports` | Luôn strict / `undefined` |
| Import JSON | `require('./data.json')` | `import data from './data.json' with { type: 'json' }` |

### Node chọn CJS hay ESM thế nào?

1. `.mjs` luôn là ESM, `.cjs` luôn là CJS.
2. `.js` thì Node tìm `package.json` gần nhất: `"type": "module"` là ESM, `"type": "commonjs"` hoặc không khai báo là CJS.
3. Từ Node 22.7, nếu không khai báo `"type"` mà file `.js` có cú pháp `import`/`export`, Node **tự phát hiện** và chạy như ESM. Đổi lại, Node phải parse hai lần và in warning `MODULE_TYPELESS_PACKAGE_JSON`. Đừng dựa vào cơ chế này, hãy luôn khai báo `"type"`.

### Interop

- **ESM import CJS**: luôn được. Default import nhận `module.exports`. Named import (`import { inc } from './x.cjs'`) chỉ chạy khi Node phân tích tĩnh được tên export, ví dụ khi code viết `exports.inc = ...` hoặc `module.exports = { inc }`.
- **CJS require ESM**: từ Node 22.12, `require()` load được ESM và trả về namespace object. Điều kiện là đồ thị ESM đó **không có top-level await**. Nếu có, Node ném `ERR_REQUIRE_ASYNC_MODULE`. Trước 22.12, bạn sẽ gặp lỗi `ERR_REQUIRE_ESM` quen thuộc.
- **Dynamic `import()`** chạy được ở cả hai hệ và trả về Promise. Đây là lối thoát cuối cùng khi CJS cần load một ESM có top-level await.
- **`createRequire(import.meta.url)`** tạo hàm `require` bên trong ESM. Dùng khi cần load một package CJS theo cách cũ, hoặc dùng `require.resolve`.

### Cache và vòng lặp phụ thuộc

Cả hai hệ đều **cache module theo đường dẫn đã resolve**. Module chỉ chạy một lần, các lần import sau nhận lại cùng một instance. Vì vậy một module export `new PrismaClient()` thực chất là singleton.

Khi có vòng lặp `a → b → a`:

- CJS trả về `module.exports` **đang dở dang** (thường là `{}`). Lỗi kiểu `x is not a function` rất khó hiểu.
- ESM dùng live binding nên truy cập sớm sẽ ném `ReferenceError: Cannot access 'x' before initialization`. Lỗi rõ hơn, nhưng nguyên nhân vẫn là thiết kế module bị vòng.

### `exports` và `imports` trong package.json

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

- `exports` là **public API** của package. Đường dẫn không liệt kê ở đây (ví dụ `@acme/contract-utils/dist/internal.js`) sẽ bị chặn với lỗi `ERR_PACKAGE_PATH_NOT_EXPORTED`. Các key `import`/`require` là **conditional exports**: Node chọn file theo cách package được load.
- `imports` khai báo alias **nội bộ**, bắt buộc bắt đầu bằng `#`. Ví dụ `import db from '#db'` thay cho `../../../db.js`. Không cần bundler hay tsconfig paths.

**Dual package hazard**: nếu package có cả bản CJS lẫn ESM, một app có thể vô tình load **cả hai bản**. Khi đó có hai instance state riêng biệt, và `instanceof` giữa hai bản trả về `false`. Khi đã có `require(esm)`, cách an toàn nhất là chỉ publish ESM (không dùng top-level await), hoặc để bản ESM chỉ là wrapper mỏng re-export từ bản CJS.

## Ví dụ

Live binding và copy. Tạo ba file trong cùng thư mục:

```js
// counter.cjs
let count = 0;
function inc() {
  count++;
}
module.exports = { count, inc }; // count được copy vào object lúc này
```

```js
// counter.mjs
export let count = 0;
export function inc() {
  count++;
}
```

```js
// main.mjs — chạy: node main.mjs
import { createRequire } from 'node:module';
import * as esm from './counter.mjs';
import { inc as cjsInc } from './counter.cjs'; // named import từ CJS vẫn chạy

const require = createRequire(import.meta.url);
const cjs = require('./counter.cjs'); // cùng instance với import ở trên (cache)

cjs.inc();
console.log('CJS count:', cjs.count); // 0: chỉ là bản copy
console.log(cjsInc === cjs.inc); // true

esm.inc();
console.log('ESM count:', esm.count); // 1: live binding

console.log(import.meta.dirname, import.meta.filename);
console.log(typeof __dirname); // 'undefined'
```

`require()` một ESM từ CJS (Node 22.12+):

```js
// legacy.cjs — chạy: node legacy.cjs
const counter = require('./counter.mjs'); // trả về namespace object
counter.inc();
console.log(counter.count); // 1

// Module có top-level await thì phải dùng dynamic import
// tla.mjs: export default await loadConfig();
(async () => {
  const { default: config } = await import('./tla.mjs');
  console.log(config);
})();
```

Subpath imports thay cho đường dẫn tương đối dài:

```js
// package.json: { "type": "module", "imports": { "#config": "./src/config.js" } }
import { config } from '#config';
```

## Lỗi thường gặp

- **Gán `exports = {...}` trong CJS.** `exports` chỉ là biến trỏ tới `module.exports`. Gán lại biến này không export được gì. Phải dùng `module.exports = {...}`.
- **Quên đuôi file trong ESM.** `import './utils'` sẽ báo `ERR_MODULE_NOT_FOUND`. TypeScript với `"module": "nodenext"` cũng yêu cầu viết `./utils.js` dù file gốc là `.ts`.
- **Dùng `__dirname` trong ESM.** Biến này không tồn tại. Dùng `import.meta.dirname` (Node 20.11+), xem bài File system và path.
- **Deep import vào package có `exports`.** Ví dụ `require('lib/dist/internal')` sẽ bị chặn. Chỉ dùng các đường dẫn package công khai.
- **Vòng lặp import giữa service.** Code chạy tới lúc gặp `undefined` thì mới lỗi. Tách phần dùng chung ra module thứ ba. Trong NestJS, đó là lúc bạn thấy mình phải dùng `forwardRef`.
- **Trộn `"type": "module"` với tool chỉ hiểu CJS**, ví dụ file config cũ dùng `module.exports`. Đổi tên file đó thành `.cjs`.

## Câu hỏi phỏng vấn

**1. Khác biệt cốt lõi giữa CommonJS và ES Modules?**

> Gợi ý: CJS load đồng bộ và động: `require` là một hàm bình thường, gọi ở đâu cũng được, export là object tạo lúc chạy. ESM là cú pháp tĩnh: Node parse và link toàn bộ đồ thị import trước khi chạy dòng code nào. Nhờ vậy ESM có live binding, top-level await, và bundler làm được tree-shaking. ESM luôn chạy strict mode và không có `__dirname`/`require`. Loader của ESM bất đồng bộ, nên hỗ trợ được top-level await.

**2. Có `require()` được một ES Module không?**

> Gợi ý: Từ Node 22.12 thì được (`process.features.require_module === true`), với điều kiện đồ thị ESM không dùng top-level await. Nếu có, Node ném `ERR_REQUIRE_ASYNC_MODULE`. Các bản cũ hơn ném `ERR_REQUIRE_ESM`, và cách duy nhất là `await import()`. Thay đổi này giúp tác giả thư viện có thể chỉ publish ESM.

**3. Live binding là gì, có ý nghĩa thực tế gì?**

> Gợi ý: Import ESM là tham chiếu chỉ-đọc tới biến trong module gốc. Module gốc đổi giá trị thì bên import thấy giá trị mới. CJS chỉ nhận object `module.exports`, primitive bị copy lúc export. Ý nghĩa thực tế: (1) vòng lặp phụ thuộc trong ESM báo lỗi TDZ rõ ràng, (2) không thể gán lại biến import (`count = 5` là TypeError), (3) mock module trong ESM khó hơn CJS. Đó là lý do Jest cần `jest.unstable_mockModule`, còn Vitest phải hoist `vi.mock`.

**4. Dual package hazard là gì? Bạn publish một thư viện hỗ trợ cả CJS lẫn ESM thế nào?**

> Gợi ý: Khi package có hai bản build, app có thể load cả hai qua hai đường khác nhau. Kết quả là state bị nhân đôi (hai cache, hai singleton) và `instanceof` giữa hai bản sai. Có ba cách: (1) chỉ publish ESM, vì Node 22 `require(esm)` được; (2) bản ESM chỉ là wrapper re-export từ bản CJS, để state chỉ nằm một chỗ; (3) giữ state ra ngoài module, ví dụ trên `globalThis`. Luôn khai báo `exports` để kiểm soát entry point.

**5. Node xác định một file `.js` là CJS hay ESM thế nào?**

> Gợi ý: Node tìm `package.json` gần nhất đi ngược lên thư mục cha và đọc field `"type"`. `"module"` là ESM, còn lại là CJS. `.mjs`/`.cjs` ghi đè quy tắc này. Node 22.7+ có syntax detection khi thiếu `"type"`, nhưng tốn thêm một lần parse và in warning, nên production luôn khai báo rõ.

## Bài tập

1. Tạo vòng lặp `a.cjs ↔ b.cjs`, trong đó `b` gọi một hàm của `a` ngay khi load. Quan sát lỗi. Làm lại với `a.mjs ↔ b.mjs` rồi so sánh thông báo lỗi.
2. Tạo package nội bộ `packages/contract-utils` có `exports` gồm `"."` và `"./clauses"`. Từ app, thử import `contract-utils/dist/internal.js` và đọc mã lỗi.
3. Viết `tla.mjs` có top-level await. Thử `require()` nó từ một file `.cjs`, ghi lại mã lỗi, rồi sửa bằng dynamic `import()`.
4. Trong một project NestJS, đọc `tsconfig.json` (`module`, `moduleResolution`) và file trong `dist/`. Xác định output là CJS hay ESM, và giải thích vì sao.

## Đọc thêm

- [Node.js: Modules: ECMAScript modules](https://nodejs.org/api/esm.html)
- [Node.js: Modules: CommonJS modules (Loading ECMAScript modules using require())](https://nodejs.org/api/modules.html#loading-ecmascript-modules-using-require)
- [Node.js: Modules: Packages (exports, imports, dual package hazard)](https://nodejs.org/api/packages.html)
- [Node.js: Publishing a package](https://nodejs.org/en/learn/modules/publishing-a-package)
