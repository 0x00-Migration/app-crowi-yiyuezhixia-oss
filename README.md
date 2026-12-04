# Crowi for Dopame OS

Crowi 是一个 Wiki / 知识库应用。本仓库把上游 Crowi 2.x（Next.js + Hono API + Hocuspocus 协同编辑）
打包成 Dopame OS 应用：只安装本应用并现场安装 MongoDB，就能在干净系统里启动、建管理员、建页面、
双窗口协同编辑、查看历史版本。

## 原项目

- 地址：https://github.com/crowi/crowi
- 版本：tag `v2.0.0-alpha.30`，提交 `2f71e7f9480ce4ca1813ad6b2518eb3895171f55`
- 许可证：MIT（见 [LICENSE](./LICENSE)，版权归 Sotaro KARASAWA 及 Crowi 贡献者）

上游工作区里的包版本号显示为 `2.0.0-alpha.31`，与 tag 名不一致，属上游版本号问题；本仓库以
tag/提交为准。

## 改了什么

1. **离线编译 i18n**（`patches/0001-offline-paraglide.patch`）
   - `packages/web/project.inlang/settings.json` 的 inlang 模块从 jsDelivr CDN 改为本地
     `@inlang/plugin-message-format`。
   - `packages/web/scripts/paraglide-compile.mjs` 改为用 `node node_modules/@inlang/paraglide-js/bin/run.js`
     直接执行，绕开 Windows/无网环境下 `.bin` shim 与 CDN 依赖。
   - `packages/web/package.json` 增加 `@inlang/plugin-message-format@4.4.0`（连同 `pnpm-lock.yaml`）。
   - 原因：构建与运行不能依赖远程网页/CDN，Dopame OS 验收环境也不保证能访问 jsDelivr。

2. **产出可随包的后端运行时**（`patches/0002-runtime-min.patch`）
   - 新增 `apps/runtime-min`，声明 API 与 6 个内置插件（storage-local、search-mongo、mail-smtp、
     renderer-katex、renderer-mermaid、renderer-crowi-legacy）为依赖。
   - 用 `pnpm deploy` 把它展开成自包含的 `runtime/api`（真实文件，不是 junction），
     这样应用包里不再需要 pnpm workspace 或开发机的全局依赖。
   - 原因：npm 上没有 `@crowi/collab`，不能简单 `bun add @crowi/api`；必须用 workspace 部署。

3. **API 只监听回环地址**（`patches/0003-api-loopback.patch`）
   - `packages/api/src/crowi/index.ts` 的 `server.listen(this.port)` 改为
     `server.listen(this.port, '127.0.0.1')`。
   - 原因：API 只应由本应用的反向代理访问，不应在局域网暴露；Dopame OS 的端口也应只在本机。

4. **适配层 `server.ts`（本仓库新增，不是上游补丁）**
   - 一个 Bun 后端拉起并托管整套进程：随包 Redis、Crowi API（含 Hocuspocus 协同）、Next.js Web。
   - 同源反向代理：HTTP 走 `/api`、`/files`、`/.well-known`、`/mcp`；WebSocket 升级走
     `/collab`、`/presence`、`/notifications`。
   - 首次启动生成并持久化 `config.json`（`SECRET_TOKEN`、`CROWI_ENCRYPTION_KEY`、`PASSWORD_SEED`、
     MongoDB 地址）；密钥重启后保持不变，已建管理员不会因重启失效。
   - MongoDB 不可达时返回中文设置页（可修改 MongoDB 地址并重试），后台每 5 秒自动重试，
     不会崩溃。
   - 在应用数据目录建立 `node_modules` 链接到随包 `runtime/api/node_modules`：API 按工作目录
     解析 `crowi.config.json` 里的插件；没有这个链接时 Bun 会回退到全局缓存/联网安装，
     干净机器上可能卡住。
   - 代理层剥掉 `/api` 前缀再转给 API：Bun 的 `Request` 不能用带流式 body 的 `Request` 重新构造，
     上游 `stripApiPrefix()` 的 `new Request(url, request)` 会让所有非 GET 请求变成空 500。
     在代理层剥前缀后，上游函数看到的是无前缀路径，直接原样返回请求。

运行时目录（`runtime/`，随仓库提交，`acdev build` 会作为 `backend.files` 打进安装包）：

```
runtime/
  api/     pnpm deploy 出的自包含 API + 插件 + collab + sharp(Linux)
  web/     Next.js standalone + 静态资源 + 运行期依赖
  redis/   Redis 8.8.0（musl 静态链接）+ ld-musl-x86_64.so.1
  bun/     Linux Bun 1.4.5，压缩为 bun.gz（原始 102 MiB，超过 GitHub 单文件上限）
```

`scripts/build-runtime.mjs` 记录并复现了这份运行时的生成步骤。

首次在 Linux 启动时，`server.ts` 会把 `runtime/bun/bun.gz` 解压到应用数据目录的
`bin/bun`（约 102 MiB）并加上可执行权限；之后直接复用，只有安装包里的压缩文件大小
变化时才重新解压。解压需要应用数据目录可写。

## 服务

### 随包带的

- **Redis 8.8.0**（`runtime/redis/redis-server`，musl 静态链接）
  - 由 `server.ts` 用同包的 `ld-musl-x86_64.so.1` 拉起，和 API/Web 属于同一个应用进程组。
  - 监听 `127.0.0.1`，端口在启动时从 20000–29999 里随机选一个空闲端口（避开 Windows 的
    临时端口段，减少探测与真正监听之间的抢占）；`--protected-mode no`
    仅因为已绑定回环，且端口随机；不落盘（`--save '' --appendonly no`）。
  - 应用退出时一起结束。
- **Crowi API + Hocuspocus 协同服务**：同一个 API 进程内的 HTTP + WebSocket 服务，监听
  `127.0.0.1` 随机端口；协同编辑使用 `@hocuspocus/server`，不是外部服务。
- **Next.js Web**：standalone 产物，监听 `127.0.0.1` 随机端口。
- **Linux Bun 1.4.5**：`runtime/bun/bun.gz`，首次启动解压到应用数据目录，作为 API 和 Web
  子进程的 JavaScript 运行时；不依赖 Dopame OS 预装 Bun/Node。

三者都只监听回环地址，页面只访问应用后端（同源），由后端按路径转发。

### 现场安装的

- **MongoDB 8.x**（开发验证用 `mongo:8`）。需要先安装并启动 `mongod`，默认地址
  `mongodb://127.0.0.1:27017/crowi`。
- 地址的三种修改方式（优先级从高到低）：
  1. 环境变量 `CROWI_MONGO_URI`；
  2. MongoDB 未连接时打开应用，在设置页填写「MongoDB 地址」并保存；
  3. 应用数据目录里的 `config.json` 的 `mongoUri` 字段。
- 不需要副本集；单机 `mongod` 即可。首次打开会进入 `/installer` 建管理员。

## 核心功能怎么验

1. **首次建管理员**：干净数据目录 + 空 MongoDB → 打开应用 → 自动进入 `/installer` →
   填用户名、姓名、邮箱、密码 → 提交 → 自动登录并进入 `/admin?welcome=installed`。
2. **建页面和子页面**：登录后新建 `/team`，再新建 `/team/handbook` → 打开
   `http://acde.local/team/handbook` 能看到子页面标题，面包屑/链接能回到 `/team`。
3. **两个窗口协同编辑**：两个窗口打开同一页面的 `/_edit?page_id=<id>` → 在 A 窗口输入文字 →
   B 窗口无需刷新即可看到同样内容 → 保存后刷新仍在。
4. **查看历史版本**：编辑并保存后打开 `/_history?path=%2Fteam%2Fhandbook` → 列表出现
   至少两条修订记录，可查看/对比。

自动化验证：

以下命令均在仓库根目录执行，需要本机 MongoDB（默认 `mongodb://127.0.0.1:27017`）。
首次建管理员用例要求目标库为空。

```sh
# 配置检查与打包
acdev check
acdev build

# F1/F2/F4：首次建管理员、父子页面、保存修订、历史列表（单应用会话）
acdev test e2e/crowi.e2e.ts --timeout 1800000 --bail
```

`CROWI_E2E_PASSWORD` 可选，默认使用测试专用密码；`CROWI_MONGO_URI` 可选，设置后会切换到
指定 MongoDB 库，不设置时使用 `config.json` / 环境变量里已配置的空库。第一条用例覆盖真实
首次安装流程，因此目标库必须为空。

以下脚本针对 `acdev build` 产出的真实后端运行（默认 `http://127.0.0.1:3100`，
可用 `CROWI_BASE` 覆盖）：

```sh
# F3：真实 Chromium 两个页面、同一后端，验证实时同步、保存、刷新后仍在
node e2e/two-window/verify.mjs

# F1/F2/F4：逐项截图与结果 JSON（要求空库）
node e2e/evidence/features.mjs

# P1：重启前写入 marker；重启同一后端后复查正文与历史
node e2e/persistence/before.mjs
# 停止后端，用同一 ACDE_APP_DATA 和同一 CROWI_MONGO_URI 重启
node e2e/persistence/after.mjs

# P2：MongoDB 停止时显示提示页，启动后自动恢复
node e2e/mongo-down/verify.mjs
```

`e2e/crowi.desktop.e2e.ts` 是桌面会话版本的双窗口测试。acdev 1.2.3 的测试桌面
会话对 `multiple: true` 应用仍只返回第一个窗口（用最小示例复现），因此该用例
在未新增窗口时会记录 `MULTIWIN` 限制并返回；F3 的产品级判定由
`e2e/two-window/verify.mjs` 完成。运行时支持第二窗口后，桌面用例会自动继续执行
完整的协同流程。

上游原版与迁移版的功能证据在 `../交付审查/Crowi/02_测试证据/`（工作区目录），
每个功能/属性一个目录，包含步骤、截图、日志、命令输出和对应提交 SHA。

## 新功能

- **MongoDB 未连接提示页**：原项目在数据库不可用时只会报错/白屏。现在打开应用会看到中文说明、
  当前 MongoDB 地址、地址输入框、「保存并重试」「只重试」，并在后台自动重连。
  验证：停掉 MongoDB 后启动应用 → 出现提示页；启动 MongoDB → 5 秒内自动恢复。
- **配置持久化**：首次启动生成的安全密钥与 MongoDB 地址写在应用数据目录 `config.json`，
  重启/关窗后页面、历史、配置都保留。
- **单页导出 Markdown**：页面右下角「导出本页 Markdown」按钮，把当前页正文下载为 `.md`。
  对应接口：`GET /__crowi/api/export?path=<页面路径>&credential=<accessToken>`。
- **子树导出 ZIP**：页面右下角「导出子树 ZIP」按钮，把当前路径及其子页面按 Markdown 文件打包下载。
  对应接口：`GET /__crowi/api/export-tree?path=<页面路径>&credential=<accessToken>`。
- **站点体检**：页面右下角「站点体检」按钮，统计总页数、空页、重复标题和不存在的站内链接。
  对应接口：`GET /__crowi/api/health-report?credential=<accessToken>`。
- **标签浏览**：页面右下角「标签浏览」按钮，汇总页面正文里 `## 标签` 小节下的 `- 标签名`。
  对应接口：`GET /__crowi/api/tags?credential=<accessToken>`，可用 `tag=<标签名>` 过滤。

这些新功能都在同源应用后端实现，不需要额外公开链接或服务器。按钮只注入到 Crowi 的正常页面，
安装页和登录页保持上游原样，避免影响安装和登录流程。

## 总管

- 总管能操作：页面保留上游原生可访问结构（表单、按钮、编辑器、历史列表），右下角扩展工具栏
  使用 `role="region"` + `aria-label`、`role="status"` + `aria-live="polite"` 状态提示和
  `data-crowi-action` 稳定标识；总管可通过标准窗口操作完成登录、建页、编辑、保存、查看历史
  以及导出、体检、标签浏览。
- 总管能调用：在 `acde.config.jsonc` 声明了 3 个 actions，页面通过 `acde:actions` 注册 handler：
  - `create_page`：参数 `{ path, body }`，新建页面。
  - `append_to_page`：参数 `{ path, text }`，在已有页面末尾追加 Markdown。
  - `list_page_revisions`：参数 `{ path, limit }`，列出页面历史版本。

实测命令（应用运行时执行）：

```sh
echo '{"path":"/acdev-action-ok","body":"# ACDE Action OK"}' | acdev action crowi create_page -
echo '{"path":"/acdev-action-ok","text":"Appended through native acdev action."}' | acdev action crowi append_to_page -
echo '{"path":"/acdev-action-ok","limit":5}' | acdev action crowi list_page_revisions -
```

三条命令均返回 `{ "ok": true, "output": ... , "approved": false }`。`approved: false` 是本机
`acdev dev` 没有系统审批代理时的正常结果，不代表 action 失败。

## AI 工具

- OpenAI Codex（CLI/桌面代理）：代码修改、构建、问题定位。
- Playwright（上游 e2e 目录）：四条核心功能的浏览器自动化与截图。
- `acdev` 1.2.3 / Bun 1.4.5 / pnpm 10.34.3：构建、打包与运行时验证。

## 构建与运行

```sh
bun install
acdev check
acdev build
```

`acdev build` 会把 `server.ts`、`backend.files`（`runtime/`）打成一个应用包；安装包在
`.acde/` 下。仓库里的 `runtime/` 已经是构建好的产物，CI 不需要重新编译上游。
