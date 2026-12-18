# react-node-sqlite-heroui 全栈骨架（平台维护，结构冻结）

NexBuild 平台在创建项目时把本骨架播种到空工作区，引擎（AI）在骨架之上编写业务代码。
**骨架结构与构建配置是冻结约定：引擎与管理员都不得修改**（详见下方「硬性规则」）。

> 本文件是**工程/平台说明**，面向开发者与引擎。面向业务使用者的应用说明请写在根目录 `README.md`。

## 技术选型

| 层 | 选型 |
| --- | --- |
| 前端 | Vite 6 + React 18 + TypeScript + Tailwind CSS v4 + HeroUI 2（`@heroui/react`，Tailwind 插件 `@heroui/theme`，framer-motion，lucide-react 图标）+ react-router-dom 6 + axios + dayjs |
| 后端 | Node.js + Express 4 + TypeScript（CJS）；开发/预览 `tsx src/server.ts`，发布 `tsc → dist` 后 `node dist/server.js` |
| 数据库 | SQLite（Node 内置 `node:sqlite` DatabaseSync），文件 `$DATA_DIR/app.db`（未设 DATA_DIR 时 `backend/data/app.db`） |

## 目录结构

```
frontend/
  package.json          # scripts: dev=vite, build=vite build（宽松，无类型门禁）, typecheck=tsc --noEmit
  vite.config.ts        # base: process.env.VITE_BASE || "/"；@vitejs/plugin-react + @tailwindcss/vite；@ 别名 → src/
  hero.ts               # HeroUI Tailwind v4 插件（src/styles.css 中 @plugin 加载）
  index.html
  tsconfig.json         # paths: @/* → src/*
  src/styles.css        # Tailwind CSS v4 + HeroUI 插件与 @source；基础背景/字体变量
  src/main.tsx          # HeroUIProvider + HashRouter 入口
  src/App.tsx           # 侧栏导航（HeroUI Button / Chip：首页 / 示例任务）+ Routes
  src/components/BackendHealthBanner.tsx
  src/api/client.ts     # axios 实例，baseURL="api"（相对串，子路径安全）
  src/pages/Home.tsx    # 仪表盘示例（Card + Chip + Divider）
  src/pages/Tasks.tsx   # 完整 CRUD 示范（Table + Modal + Input/Select/Textarea ↔ /api/tasks）
backend/
  package.json          # deps: express；devDeps: tsx, typescript, @types/*；start=tsx src/server.ts
  tsconfig.json         # commonjs / ES2022 / outDir dist / rootDir src / strict
  src/server.ts         # 入口：PORT 环境变量、/health/live、路由挂载、统一错误处理
  src/db.ts             # node:sqlite DatabaseSync 连接 + 建表（所有持久化必须经过这里）
  src/routes/tasks.ts   # /api/tasks CRUD 示范（列表分页/详情/创建/更新/删除）
  data/                 # 本地开发数据库文件目录（app.db 运行时生成，勿入库）
```

## 业务代码写在哪里

- 前端页面：`frontend/src/pages/`（参照 `Tasks.tsx`），并在 `frontend/src/App.tsx` 注册导航与路由。
- 前端接口调用：`frontend/src/api/`（一律使用 `client.ts` 的 `apiClient` 实例）。
- 后端路由：`backend/src/routes/`（参照 `tasks.ts`），并在 `backend/src/server.ts` 以 `/api/**` 前缀挂载。
- 数据表：`backend/src/db.ts`（`CREATE TABLE IF NOT EXISTS`，幂等）。

## 硬性规则（引擎不得违反）

1. 不得重写/删除 `frontend/vite.config.ts`、`frontend/hero.ts`、两侧 `tsconfig.json`、`package.json` 的 scripts；不得移动构建产物位置（`frontend/dist`、`backend/dist`）。
2. 所有持久化一律通过 `backend/src/db.ts` 的 SQLite；禁止引入其他数据库或 ORM 原生依赖。
3. 后端必须监听 `process.env.PORT`，必须保留 `GET /health/live`（平台健康检查）。
4. `DATA_DIR` 语义：设置了 `DATA_DIR` 时数据库文件为 `$DATA_DIR/app.db`（发布容器固定 `DATA_DIR=/data`，容器重建数据不丢）；未设置时为 `backend/data/app.db`。代码中不要写死数据库路径。
5. 界面文案一律中文，组件库使用 HeroUI 2（`@heroui/react` 已内置，如 Button / Card / Input / Select / Table / Modal / Chip / Tabs 等）；**不要引入 antd 或其他组件库**，也不要新增未安装的第三方依赖。
6. 前端请求不要硬编码 `http://localhost`——`apiClient` 的 baseURL 已处理本地/预览/发布三种子路径。
7. 视觉身份按项目定制：通过 HeroUI 组件 props（color / variant / radius / shadow）与 Tailwind class 统一风格，并改写 `src/styles.css` 的 `--app-*` 变量；不要保留骨架默认蓝色外观，也不要另起一套 CSS 组件库。

## 本地运行（脱离平台时）

```
cd backend && npm install && npm start          # PORT 未设置时监听 3000
cd frontend && npm install && npm run dev       # vite dev server；开发时可配 proxy 或直连后端
```
