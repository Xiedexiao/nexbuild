# NexBuild v4：全栈框架模板（React + TypeScript 后端 + SQLite）

> 用户要求：平台生成的应用要包含**前后端完整框架**——前端 React + 好用开源组件库，后端 TypeScript 技术栈，
> 需要持久化时用 SQLite。方案：平台维护**确定性骨架**（skeleton），创建项目时播种到工作区，pi 引擎在骨架上
> 写业务（smart-build"固定脚手架 + Agent 补业务"模式）。骨架选型即冻结约定，引擎与管理员不得改结构。
> 契约（已冻结+rebuild）：`nb_templates.skeleton_key`、`TemplateDto.skeletonKey`、`createTemplateRequest.skeletonKey`、
> `SKELETON_REACT_NODE_SQLITE="react-node-sqlite"`、`APP_DATA_DIR_ENV="DATA_DIR"`。

## 1. 骨架技术选型（冻结）

| 层 | 选型 | 理由 |
| --- | --- | --- |
| 前端 | Vite 6 + React 18.3 + TypeScript + **antd 5** + @ant-design/icons + react-router-dom 6 + axios + dayjs | antd 是最成熟的中文生态开源组件库（表格/表单/弹窗开箱即用）；React 18+antd 5 是 LLM 最熟练组合 |
| 后端 | Node.js + **TypeScript** + Express 4；开发/预览 `tsx src/server.ts`，发布 `tsc → dist` 后 `node dist/server.js` | 用户指定 TS 技术栈；预览免编译快、发布产物纯净（omit-dev 后无 tsx/typescript） |
| 数据库 | **SQLite via `node:sqlite`（Node 24 内置 DatabaseSync）**，文件 `DATA_DIR/app.db`（未设 DATA_DIR 时 `backend/data/app.db`） | 免原生编译（worker slim 镜像无 node-gyp，better-sqlite3 不可靠）；与平台"数据库"页签（同为 node:sqlite 只读浏览）天然互通；发布容器 DATA_DIR=/data 持久绑定 |
| 模块制 | 后端 CJS（无 "type":"module"，tsc module=commonjs） | 规避 ESM 扩展名/interop 的 LLM 高频错误 |

## 2. 骨架目录（packages/platform-worker/skeletons/react-node-sqlite/，平台维护，随镜像分发）

```
frontend/
  package.json        # scripts: dev=vite, build=vite build（宽松：不做类型门禁）, typecheck=tsc --noEmit
  vite.config.ts      # base: process.env.VITE_BASE || "/"；@vitejs/plugin-react
  index.html  tsconfig.json
  src/main.tsx        # BrowserRouter basename=BASE_URL 去尾斜杠；antd ConfigProvider zhCN
  src/App.tsx         # Layout（Sider 导航：首页/示例任务）+ Routes
  src/api/client.ts   # axios.create({ baseURL: `${import.meta.env.BASE_URL}api` })  ← 子路径安全
  src/pages/Home.tsx  # 仪表盘占位（antd Statistic/Card）
  src/pages/Tasks.tsx # 完整 CRUD 示范（Table+Modal Form+Popconfirm ↔ /api/tasks）
backend/
  package.json        # deps: express；devDeps: tsx, typescript, @types/express, @types/node
                      # scripts: start=tsx src/server.ts, dev=tsx watch src/server.ts, build=tsc -p tsconfig.json
  tsconfig.json       # commonjs/es2022/outDir dist/rootDir src/strict/esModuleInterop/skipLibCheck
  src/server.ts       # express；PORT env；挂 /health/live + src/routes/*；统一错误处理
  src/db.ts           # node:sqlite DatabaseSync；路径=DATA_DIR?join(DATA_DIR,'app.db'):join(__dirname,'..','data','app.db')；建表
  src/routes/tasks.ts # /api/tasks CRUD 示范（列表分页/创建/更新/删除）
  data/.gitkeep
README.md             # 结构、约定、引擎指引（在哪加页面/路由；不得改构建配置与产物结构；DATA_DIR 语义）
```
（@types/node 若缺 node:sqlite 类型则骨架内置 `src/types/node-sqlite.d.ts` 垫片——G1 实装验证后定。）

## 3. 平台管线改造

### worker（G1）
1. **播种**：turn 开始时，若 template.skeletonKey 非空且工作区为空（无 frontend/、backend/、index.html）→ 从
   `packages/platform-worker/skeletons/{key}/` 递归拷贝（import.meta.dirname 相对定位包根）。播种失败 → turn.failed 可读错误。
2. **提示词**：首轮 scaffoldPrompt 追加骨架就绪段（结构、在哪写业务、禁止改构建配置/产物结构、DATA_DIR 语义、
   数据库文件位置）。续轮不重复。
3. **预览**：现有逻辑已覆盖（frontend/package.json → npm install + vite；backend scripts.start=tsx → npm install 全量 + start）。
   确认 tsx 冷启动就绪探测（/health/live）与 15 分钟安装预算足够 antd 体量。
4. **发布（TS 分支）**：backend 有 tsconfig.json+build script 时：npm install（全量）→ npm run build →
   制品 server/ = dist/ + package.json + 生产依赖（install --omit=dev 或 prune）→ manifest startCommand=`node dist/server.js`
   （约定入口 src/server.ts→dist/server.js；scripts.start 的 tsx 路径可推导）。纯 JS 后端（无 build）走现有 B8 路径不变。
   vite build 沿用 VITE_BASE=/apps/{slug}/ 注入。
5. 骨架自带 node_modules 绝不入库入镜像（skeletons 目录只有源码；.dockerignore/gitignore 确认）。

### server（G2）
1. 迁移 `0004_template_skeleton.sql`：`ALTER TABLE nb_templates ADD COLUMN IF NOT EXISTS skeleton_key text`（幂等+journal）。
2. 种子模板 `react-fullstack`（name「全栈应用（React+Node TS+SQLite）」，category=fullstack，skeleton_key=react-node-sqlite，
   systemPrompt/scaffoldPrompt 按 §1/§2 约定撰写：业务写进 frontend/src/pages+src/api、backend/src/routes+src/db，
   数据一律走 src/db.ts 的 SQLite，不得改 vite/tsc 配置与目录结构，界面中文+antd）。逐 key 幂等种子（现有机制）。
3. `DEFAULT_SETTINGS.default_template_key` → `"react-fullstack"`（新装默认全栈；存量库由管理台/集成时切换）。
4. TemplateDto/create/update 透传 skeletonKey；管理台模板接口可读写该字段。
5. 测试：种子含新模板、DTO 映射、update 保留 skeletonKey。

### deployer + compose + 管理台小改（G3）
1. 应用容器 env 注入 `DATA_DIR=/data`（APP_DATA_DIR_ENV；serve.mjs 需把 DATA_DIR 透传给后端子进程——核实并补）。
2. compose：worker 增加 npm 缓存持久化 `./data/npm-cache:/npm-cache` + env `NPM_CONFIG_CACHE=/npm-cache`
   （permissions 服务补 chown 1000）——antd 体量下二次安装从分钟级降到秒级。
3. web 管理台模板表单：skeletonKey 输入框（提示"留空=引擎从零生成；内置 react-node-sqlite"）+ 表格列展示。
4. 测试：容器 spec env 含 DATA_DIR=/data；serve.mjs 子进程 env 透传（node 单测 spawn 验证）。

### e2e + 文档（G4）
新增**重步骤 43**（`E2E_SKIP_HEAVY=1` 可跳；docker 变体默认跑）：
- 用 templateKey=react-fullstack 创建项目 → 文件树含骨架关键文件（frontend/package.json、src/pages/Tasks.tsx、
  backend/src/server.ts、src/db.ts）→ 预览（真实 npm install react+antd，≤10min 预算）→ `/preview/{id}/` 返回 vite 页面
  （含 @vite/client 或 /src/main.tsx 引用）→ `/preview/{id}/api/tasks` 200 JSON → `/preview/{id}/health/…` 略 →
  发布 → release active + artifactKind=node + manifest startCommand=node dist/server.js → 容器 `/apps/{slug}/` 返回
  构建后 React 页面（assets/ 引用）、`/apps/{slug}/api/tasks` 200 → POST 创建一条任务 → `deploy/data/apps/{hash16}/app.db`
  出现且 `/projects/{id}/data/files` 能列出该 sqlite（数据库页签后端链路）→ rows 接口读到该任务。
- 文档：04-delivery 增 §9（v4 全栈模板）、README 功能表/快速开始补默认模板说明、runbook §A5。

## 4. 泳道与所有权

| 泳道 | 独占目录 |
| --- | --- |
| G1 | packages/platform-worker/**（含 skeletons/**） |
| G2 | packages/platform-server/**（含 drizzle/0004） |
| G3 | packages/platform-deployer/**、deploy/**、packages/platform-web/src/features/admin/pages/templates.tsx（仅此文件） |
| G4 | scripts/e2e-local.mjs、specs/zhida/**、README.md |

冻结区不变（platform-shared 由 orchestrator 维护）。集成顺序：G1/G2/G3 并行 → orchestrator 重建镜像+迁移+切默认模板 →
G4 重步骤 43 + 双变体回归 → 浏览器抽查（复用 /tmp/e3-f2 驱动）。

## 5. 验收

1. 新建项目（默认模板=react-fullstack）→ 骨架落工作区，引擎在其上完成业务（mock 或真实模型均可）。
2. 预览：vite dev 页面 + express TS 后端（tsx）+ SQLite CRUD 全通；数据库页签可浏览 app.db。
3. 发布：tsc 编译产物上线（生产容器无 tsx/typescript），`/apps/{slug}` React 页面 + `/api/tasks` + 数据持久化在
   `deploy/data/apps/{hash16}/app.db`，容器重建数据不丢。
4. 既有 42 步 e2e 双变体不回归；根门禁 exit 0。
