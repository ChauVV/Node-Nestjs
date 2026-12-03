## Mục tiêu

- Đọc hiểu `package.json` của một service: scripts, các loại dependency, `engines`, `overrides`.
- Nắm semver, đọc đúng range `^`, `~`, đặc biệt với phiên bản `0.x`.
- Hiểu lockfile giải quyết vấn đề gì, khi nào dùng `npm install` và khi nào dùng `npm ci`.
- Biết chẩn đoán cây dependency và giảm rủi ro tấn công chuỗi cung ứng (supply chain).

## Khái niệm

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

| Field | Ý nghĩa |
|---|---|
| `dependencies` | Cần lúc chạy production. |
| `devDependencies` | Chỉ cần khi dev, build, test. `npm ci --omit=dev` bỏ qua nhóm này. |
| `peerDependencies` | Dành cho thư viện/plugin: "tôi chạy chung với bản X mà app của bạn đã cài". Ví dụ một module NestJS khai báo `@nestjs/common` là peer để không kéo vào bản thứ hai. npm 7+ tự cài peer. Nếu xung đột, npm báo lỗi `ERESOLVE`. |
| `optionalDependencies` | Cài lỗi thì bỏ qua, không làm hỏng cả lần install. |
| `engines` | Phiên bản Node được hỗ trợ. npm chỉ cảnh báo, trừ khi bật `engine-strict=true` trong `.npmrc`. |
| `private: true` | Chặn `npm publish` nhầm code nội bộ lên registry công khai. |
| `overrides` | Ép phiên bản cho một dependency bắc cầu (transitive). Hay dùng để vá CVE khi thư viện cha chưa ra bản mới. |
| `type`, `exports`, `imports` | Xem bài CommonJS và ES Modules. |

### Semver

Phiên bản có dạng `MAJOR.MINOR.PATCH`. MAJOR là thay đổi phá vỡ tương thích, MINOR là thêm tính năng, PATCH là sửa lỗi.

| Range | Khớp | Không khớp |
|---|---|---|
| `1.4.2` | đúng `1.4.2` | `1.4.3` |
| `~1.4.2` | `>=1.4.2 <1.5.0` | `1.5.0` |
| `^1.4.2` | `>=1.4.2 <2.0.0` | `2.0.0` |
| `^0.4.2` | `>=0.4.2 <0.5.0` | `0.5.0` |
| `^0.0.4` | chỉ `0.0.4` | `0.0.5` |
| `^1.4.2` với prerelease | | `1.5.0-beta.1` |

Quy tắc của `^`: **giữ nguyên số khác 0 đầu tiên tính từ trái**. Với `0.x`, mỗi lần tăng MINOR được coi là breaking. Prerelease chỉ khớp khi range cũng ghi prerelease trên cùng bộ `MAJOR.MINOR.PATCH`.

Semver là **lời hứa** của tác giả, không phải bảo đảm. Một bản patch vẫn có thể làm hỏng app của bạn. Đó là lý do cần lockfile.

### Lockfile

`package-lock.json` ghi lại **toàn bộ cây** dependency, kể cả dependency bắc cầu. Mỗi package có version chính xác, URL `resolved` và hash `integrity` (sha512). Nhờ đó, máy dev, CI và production cài ra cùng một cây, và npm từ chối tarball bị sửa đổi.

| | `npm install` | `npm ci` |
|---|---|---|
| Nguồn | `package.json` + lockfile | Chỉ lockfile, và lockfile phải khớp `package.json` |
| Sửa lockfile? | Có thể | Không bao giờ. Lệch là fail ngay |
| `node_modules` | Cập nhật dần | Xoá rồi cài lại từ đầu |
| Dùng khi | Dev, thêm hoặc bỏ package | CI, Docker build, deploy |

Luôn commit lockfile, kể cả với thư viện. Người dùng thư viện không dùng lockfile của nó, nhưng CI của chính thư viện thì cần.

### Hoisting và phantom dependency

npm "làm phẳng" (hoist) cây dependency vào `node_modules` ở thư mục gốc. Hệ quả là code của bạn `import 'pako'` vẫn chạy dù `pako` không có trong `package.json`, chỉ vì `pdf-lib` kéo nó vào. Đây gọi là **phantom dependency**. Đến khi `pdf-lib` bỏ `pako` thì app hỏng. pnpm dùng layout symlink nghiêm ngặt nên chặn được lỗi này.

### Scripts

- `npm run <tên>`. `npm test` và `npm start` có lệnh tắt.
- `node_modules/.bin` được thêm vào `PATH`, nên `"lint": "eslint ."` chạy được mà không cần `npx`.
- `pre<tên>`/`post<tên>` tự chạy trước/sau script `<tên>`.
- Truyền thêm tham số sau `--`: `npm test -- --test-only`.
- Node 22 có `node --run <tên>`. Lệnh này khởi động nhanh hơn `npm run` vì không phải load npm, nhưng **không chạy** `pre`/`post`.
- Script vòng đời `preinstall`/`postinstall` của **mọi package trong cây** sẽ chạy code tuỳ ý khi bạn cài đặt. Đây là đường tấn công supply chain phổ biến nhất.

## Ví dụ

Khởi tạo project và thêm dependency:

```bash
mkdir contract-api && cd contract-api
npm init -y
npm pkg set type=module
npm pkg set private=true --json
npm install pdf-lib            # ghi "^1.17.1" vào dependencies
npm install -D semver          # devDependencies
npm install -E zod             # --save-exact: ghi đúng version đang cài, không có ^
```

Xem ai kéo một package vào cây:

```bash
npm explain @pdf-lib/standard-fonts
# @pdf-lib/standard-fonts@1.0.0
# node_modules/@pdf-lib/standard-fonts
#   @pdf-lib/standard-fonts@"^1.0.0" from pdf-lib@1.17.1
#   node_modules/pdf-lib
#     pdf-lib@"^1.17.1" from the root project
```

Kiểm tra một range khớp những version nào bằng CLI của `semver` (đã cài ở trên):

```bash
npx semver -r "^0.4.2" 0.4.1 0.4.2 0.4.9 0.5.0 1.0.0
# 0.4.2
# 0.4.9
```

Các lệnh dùng hằng ngày:

```bash
npm outdated                 # Current / Wanted (theo range) / Latest
npm update pdf-lib           # nâng trong phạm vi range, cập nhật lockfile
npm ls --all                 # in toàn bộ cây
npm audit --omit=dev         # chỉ quan tâm lỗ hổng trong dependency production
npm ci --omit=dev            # cài cho image production
```

Vá một dependency bắc cầu bằng `overrides`, có thể ép toàn cục hoặc chỉ dưới một package cha:

```json
{
  "overrides": {
    "semver": "^7.5.2",
    "pdf-lib": { "pako": "1.0.11" }
  }
}
```

Sau khi sửa, chạy `npm install` rồi `npm ls semver` để chắc chắn cả cây đã dùng bản mới.

## Lỗi thường gặp

- **Không commit lockfile**, hoặc xoá lockfile để "sửa lỗi install". Làm vậy là âm thầm nâng cấp hàng trăm package bắc cầu cùng lúc.
- **Dùng `npm install` trong CI/Dockerfile.** Build không tái lập được. Dùng `npm ci`.
- **Đặt package cần lúc runtime vào `devDependencies`.** Local vẫn chạy, nhưng production cài với `--omit=dev` thì crash. Ngược lại, để `typescript` hay `@types/*` trong `dependencies` thì image phình to.
- **Nghĩ `^0.4.2` cho phép lên `0.5.0`.** Không cho phép. Với `0.x`, MINOR chính là breaking change.
- **Dùng `--force` hay `--legacy-peer-deps` để vượt `ERESOLVE` rồi quên.** Bạn đang chạy với cặp phiên bản mà tác giả nói là không tương thích.
- **Trộn package manager.** Có cả `package-lock.json` lẫn `pnpm-lock.yaml` trong repo thì mỗi người cài ra một cây khác nhau.
- **Phantom dependency**: import package không khai báo trong `package.json`.

## Câu hỏi phỏng vấn

**1. `^1.2.3`, `~1.2.3` và `^0.2.3` khác nhau thế nào?**

> Gợi ý: `^1.2.3` là `>=1.2.3 <2.0.0`, cho phép minor và patch. `~1.2.3` là `>=1.2.3 <1.3.0`, chỉ cho phép patch. `^0.2.3` là `>=0.2.3 <0.3.0`, vì `^` giữ nguyên số khác 0 đầu tiên. Range chỉ quyết định version nào **được phép**. Version **thực sự cài** do lockfile quyết định.

**2. `npm install` và `npm ci` khác nhau ra sao? Vì sao cần lockfile?**

> Gợi ý: Range trong `package.json` cho phép nhiều version, nên hai lần cài ở hai thời điểm có thể ra hai cây khác nhau. Lockfile ghi lại version, nguồn và hash của từng node trong cây. `npm ci` cài đúng theo lockfile, xoá `node_modules` cũ, và fail nếu lockfile lệch `package.json`. Vì vậy nó deterministic và hợp với CI/Docker. `npm install` có thể cập nhật lockfile, chỉ dùng khi dev.

**3. Một dependency bắc cầu có CVE, thư viện cha chưa ra bản vá. Bạn xử lý thế nào?**

> Gợi ý: (1) `npm explain <pkg>` xem nó đi vào cây qua đường nào. (2) Đánh giá xem code path có lỗ hổng có thực sự chạy tới không, và nó nằm ở prod hay chỉ ở dev. (3) Nếu thư viện cha có bản mới, ưu tiên nâng thư viện cha. (4) Nếu không, dùng `overrides` ép lên bản đã vá, ưu tiên bản cùng major. Chạy test đầy đủ rồi kiểm tra lại bằng `npm ls`. (5) Ghi chú lý do override và mở issue/PR cho upstream, để sau này còn gỡ.

**4. `dependencies`, `devDependencies` và `peerDependencies`: khi viết một thư viện dùng chung cho nhiều service NestJS, bạn khai báo `@nestjs/common` ở đâu?**

> Gợi ý: Khai báo ở `peerDependencies` với range rộng (ví dụ `^11 || ^12`), và thêm vào `devDependencies` để test. Nếu đặt ở `dependencies`, app có thể có hai bản `@nestjs/common`: decorator và DI token lệch nhau, `instanceof` sai. Với app (không phải thư viện), mọi thứ cần lúc runtime nằm ở `dependencies`.

**5. Bạn giảm rủi ro supply chain attack thế nào?**

> Gợi ý: Commit lockfile và dùng `npm ci` (có kiểm tra integrity). Review diff lockfile trong PR. Chạy `npm audit` trong CI. Cân nhắc `--ignore-scripts` (nhưng sẽ hỏng package native như `bcrypt`, `sharp`, nên phải bật lại có chọn lọc). Dùng Renovate/Dependabot có độ trễ trước khi nâng bản mới phát hành. Hạn chế số dependency. Dùng registry proxy nội bộ. Bật 2FA và provenance khi publish. Những vụ như `event-stream` (2018) hay hàng loạt package phổ biến bị chiếm tài khoản maintainer năm 2025 đều đi qua đúng các đường này.

## Bài tập

1. Tạo project, cài `pdf-lib`. Mở `package-lock.json`, tìm entry `node_modules/pdf-lib` và giải thích các field `version`, `resolved`, `integrity`.
2. Sửa tay version của `pdf-lib` trong `package.json` thành `^1.16.0` mà không cập nhật lockfile. Chạy `npm ci` và đọc thông báo lỗi.
3. Dùng `npx semver -r` để kiểm tra lại toàn bộ bảng range ở trên, thêm trường hợp `~0.4.2` và `1.x`.
4. Trong project NestJS của bạn, chạy `npm ls --all` để tìm một package có hai version khác nhau trong cây. Dùng `npm explain` giải thích vì sao.
5. Thêm script `"pretest"` rồi so sánh `npm test` với `node --run test`.

## Đọc thêm

- [npm Docs: package.json](https://docs.npmjs.com/cli/v10/configuring-npm/package-json)
- [npm Docs: package-lock.json](https://docs.npmjs.com/cli/v10/configuring-npm/package-lock-json)
- [npm Docs: npm ci](https://docs.npmjs.com/cli/v10/commands/npm-ci)
- [npm Docs: scripts](https://docs.npmjs.com/cli/v10/using-npm/scripts)
- [Semantic Versioning 2.0.0](https://semver.org/)
- [Node.js CLI: --run](https://nodejs.org/api/cli.html#--run)
