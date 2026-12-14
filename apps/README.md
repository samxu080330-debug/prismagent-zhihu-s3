# PrismAgent 第一阶段开发环境

使用 Node.js 24、npm、Docker Compose v2 和本机 Chrome。在仓库根目录执行以下命令。

旧版 AT01 要求根工作区始终只有三个成员。新版私有包通过根目录的 `file:` 依赖链接，共用锁文件，不改动旧版工作区清单。

```sh
npm ci
npm run db:p1
npm run migrate:p1
npm run dev:p1
```

前三步准备依赖、MySQL 和表结构。之后每次开发只需保持容器运行，执行 `npm run dev:p1`。打开 [本地页面](http://127.0.0.1:5174)，看到“API 正常，数据库已连接”即表示浏览器通过 Vite 代理访问了 Node.js 和实际数据库。若服务断开，重新检查会再次请求。按 Ctrl+C 关闭两个应用。`docker compose -f apps/compose.yaml down` 停止容器并保留卷。

- API 只在 `127.0.0.1:8790` 监听。启动前核对迁移记录，未建库或缺迁移时按提示重跑前两条数据库命令。`GET /api/health` 每次查询迁移记录，运行时数据库不可用会返回 503。
- 本地和 CI 共用 `apps/compose.yaml` 固定的 MySQL 8.4 镜像，端口为 `127.0.0.1:33084`。库名 `prism_p1`，开发用户 `prism` 的公开测试口令只用于该隔离容器。不要使用生产数据或凭据。迁移 000 在记录版本前校验引擎、字符集、严格模式和 UTC 会话。后续迁移在 `packages/db/migrations` 按顺序新增，并注册到 `packages/db/src/index.ts`。
- 模型、搜索默认均为 fake。先移除真实接口密钥，`MODEL_MODE`、`ZHIHU_MODE`、`PRISM_UPSTREAM_MODE` 如有设置只能是 `fake`。不会读取旧版的配置文件。
- `npm run build:p1` 做类型检查和客户端打包。`npm run test:p1` 验证数据库与 API，`npm run test:p1:web` 用 Chrome 验证桌面和窄屏。非默认位置可指定 `CHROMIUM_EXECUTABLE`。测试会写开发库，使用专用测试实例。旧版继续使用原有 `npm run dev`、`npm test` 和 `npm run build`。
