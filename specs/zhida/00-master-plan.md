# 智搭（ZhiDa）总体计划 — Master Plan

> **技术基线以 [00-architecture.md](00-architecture.md) 为准**（包名 `@nexbuild/platform-*`、5 个工作流 WS1-WS5、
> drizzle/RpcClient/JWT 选型均以该文件为权威）。本文件保留目标、里程碑与调研结论作为背景；
> 与本文件冲突处，一律以 00-architecture.md 为准。泳道进度见 [02-task-board.md](02-task-board.md)。

- 创建日期：2026-09-15
- 目标目录：`/home/xiedexiao/code/NexBuild`
- 产品名：**智搭（ZhiDa）** —— 对标飞书妙搭的自然语言应用创建、预览、发布与治理平台
- 当前技术栈（`063dbff 引入pi引擎`）：**Pi Agent Harness monorepo**（npm workspaces，TypeScript，
  Node >= 22.19，ESM，biome，vitest，tsgo）。AI 生成引擎 = `@earendil-works/pi-coding-agent`（SDK 进程内驱动）。
- 参考项目：`/home/xiedexiao/code/smart-build`（Python 版智搭：管理台 17 视图、模型网关、发布流程、docker 拓扑）。
- 仓库历史参照：`ffbb897` 之前的 Python 平台（81 端点 API 面、实体模型）作为设计清单
  （`git show ffbb897:docs/04-api-reference.md`）。

---

## 1. 目标（Objective）

在 pi 技术栈上构建多用户 AI 应用生成平台"智搭"：

1. **Docker 部署**：前后端服务容器化（web / api / worker / postgres / redis），一条 compose 起全栈。
2. **PostgreSQL + Redis**：PG 为控制平面唯一权威存储；Redis 只做队列/缓存/事件扇出（状态必须可从 PG 重建）。
3. **账号登录**：注册/登录/会话（access+refresh）/RBAC（platform_administrator、user）/bootstrap admin/审计。
4. **管理台**（参照 smart-build）：总览、用户、模型网关（runtime models + 连通测试 + 任务角色路由）、模板、
   平台设置（公开地址/生成并发/用户选模型开关）、应用治理、部署管理、运行监控、Token 用量、审计日志。
   **配置后运行时生效**：模型配置走"平台内置 OpenAI 兼容网关 + 每请求读库"，下一个模型请求即用新配置；
   设置项由 worker/server 轮询或每任务重读。
5. **平台功能**（参照 smart-build）：自然语言创建应用 → pi agent 在独立 workspace 生成 → 实时预览 →
   对话迭代 → **发布**（不可变 Release → 部署 → 健康门禁 → `/r/<slug>` 路由 → 回滚/下线）。

## 2. 引擎集成决策（pi）

- **进程内 SDK 驱动**（packages/coding-agent/docs/sdk.md）：worker
  `import { createAgentSession, ModelRuntime, SessionManager, DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent"`；
  每个生成 Run 一个 `AgentSession`：`cwd` = 项目 workspace，`tools` 白名单（read/write/edit/bash/grep/find/ls），
  `systemPromptOverride` = 智搭应用生成提示词（含模板/需求注入），`SettingsManager.inMemory()`（平台托管设置）。
- **事件映射**：`session.subscribe`（message_update/tool_execution_*/agent_start/agent_end/turn_end）→
  run_steps + conversation_events（PG）→ Redis pub/sub → SSE 时间线。取消 = `session.abort()` + `dispose()`。
- **模型网关（管理台配置生效的核心机制）**：server 暴露内部 OpenAI 兼容端点 `POST /gateway/v1/chat/completions`；
  每次请求实时从 PG 读 runtime_models（provider/base_url/credential/角色别名 auto|small|requirements|review）→
  代理上游 → 记录 model_usage_records。worker 给 pi 配 custom provider，`baseUrl` 指向平台网关，
  `apiKey` 为 worker 服务令牌。管理台改模型配置 → 下一个请求即生效（零缓存，对齐 smart-build 机制）。
- **安全边界**：pi 无内置权限系统（README）→ 生成任务容器化运行即边界（docs/containerization.md plain Docker 模式）；
  workspace 每项目独立目录；worker 容器不挂载 docker.sock。

## 3. 交付物（Deliverables）

| 编号 | 交付物 | 位置 | 验收方式 |
|---|---|---|---|
| D1 | 设计与调研文档 | `specs/zhida/` | 架构、API 参考、管理台规格齐全 |
| D2 | 平台共享包（契约/DB/认证/agent 桥/发布） | `packages/zhida-*` | tsgo typecheck + 聚焦 vitest 通过 |
| D3 | 控制平面 API 服务 | `packages/zhida-server` | 可启动；/api/v1 端点可用 |
| D4 | 生成 worker | `packages/zhida-worker` | 消费队列跑通一次 pi 生成 |
| D5 | 前端（用户端+管理台） | `apps/zhida-web` | `vite build` 成功；主要旅程可用 |
| D6 | 数据库 schema + 迁移 | `packages/zhida-db` | 空库可迁移+种子 |
| D7 | Docker 部署 | `docker/` | `docker compose up` 全栈可用 |
| D8 | 验证记录 | `specs/zhida/06-verification.md` | 关键旅程实测证据 |

## 4. 里程碑（Milestones）

| 里程碑 | 内容 | 完成判据 |
|---|---|---|
| **M0** | 调研 + 架构设计 + monorepo 骨架 | 本文档 + 01-architecture + 骨架可 typecheck |
| **M1** | 数据层 + 认证：PG schema/迁移、Redis 接入、注册/登录/RBAC/守卫 | 接口测试全绿 |
| **M2** | 控制平面 API + 管理台（用户/模型网关/模板/设置/审计）且配置生效 | 管理台端到端可用 |
| **M3** | 生成流水线：应用/会话/Run → worker → pi agent → 步骤事件 → SSE 时间线 | 一条自然语言请求产出可预览应用 |
| **M4** | 预览 + 发布：preview、Release 冻结、部署、健康门禁、`/r/<slug>`、回滚 | 发布/回滚 e2e 通过 |
| **M5** | 前端完整对接：登录→工作台→生成→预览→发布→已发布应用→管理台 | 主要用户旅程可用 |
| **M6** | Docker 全栈部署 + 验证交付 | compose 一键起；验证记录齐全 |

## 5. 五条并行泳道（5 并发推进）

| 泳道 | 主题 | 文件所有权边界 |
|---|---|---|
| **L1 基础设施/Docker** | compose、Dockerfile、nginx、dev 脚本、健康检查 | `docker/`、`scripts/zhida/*` |
| **L2 数据层** | PG schema + 迁移、仓储、Redis/BullMQ、平台设置存储与热读取 | `packages/zhida-db`、`packages/zhida-config` |
| **L3 认证与账号** | scrypt 口令、令牌签发/校验、会话、RBAC、守卫、bootstrap admin、登录限速、审计写入 | `packages/zhida-auth`、`packages/zhida-server/src/routes/auth.ts`、`apps/zhida-web/src/features/auth/` |
| **L4 管理台** | admin API + 管理台前端 + 模型网关代理 + 用量统计 + 配置生效机制 | `packages/zhida-server/src/routes/admin*.ts`、`packages/zhida-server/src/gateway/`、`apps/zhida-web/src/features/admin/` |
| **L5 平台核心** | 应用/会话/Run 编排、pi agent-bridge、预览、发布/部署/路由、工作台前端 | `packages/zhida-agent`、`packages/zhida-worker`、`packages/zhida-server/src/{routes/apps.ts,routes/runs.ts,preview/,publish/}`、`apps/zhida-web/src/features/{workbench,studio,releases}/` |

共享骨架（server 引导、contracts、前端壳、tsconfig paths）由编排主线先行落地；泳道只增不改共享文件。

## 6. 工程约定（遵守 pi 仓库规则，见根 AGENTS.md）

- npm workspaces；**新包依赖精确版本**（check:pinned-deps）；`npm install --ignore-scripts`。
- 仅可擦除 TS 语法（无 enum/namespace/参数属性）；相对导入带 `.ts` 扩展名；无内联 import；无 `any`。
- 代码变更后跑 `npm run check`（biome + tsgo + 门禁脚本）；测试用 `./test.sh` 或包内 vitest 单文件。
- 不主动 commit（除非用户要求）；只 stage 本会话文件。
- 新包 `private: true`（不发布，绕开 shrinkwrap/发布门禁）；根 `tsconfig.json` paths 增加 `@zhida/*` 源级映射；
  前端放 `apps/zhida-web`（root package.json workspaces 增加 `apps/*`），避开根 tsgo 的 Node 面检查。
- 平台包测试放 `packages/zhida-*/test/*.test.ts`（vitest，仿 pi 包约定）；不触发真实 LLM（网关 mock/faux）。

## 7. 端口与环境约定

| 服务 | 端口 | 说明 |
|---|---|---|
| api（dev） | `8100` | zhida-server（Fastify） |
| web（dev） | `5273` | Vite dev，`/api`、`/gateway`、`/events`、`/r` 代理到 8100 |
| 预览 | `8300+` | 每预览会话动态分配（server 管理的子进程/静态服务） |
| 已发布应用 | `8200+` 或统一路由 | `/r/<slug>` 由 server 反代到部署进程 |
| compose 对外 | `${ZHIDA_PORT:-18080}` → web(nginx) `:80` | 仅 web 暴露 |
| postgres/redis | compose 内网；dev 可映射 `15432`/`16379` | |

环境变量前缀 `ZHIDA_*`（如 `ZHIDA_DATABASE_URL`、`ZHIDA_REDIS_URL`、`ZHIDA_SESSION_SECRET`、
`ZHIDA_BOOTSTRAP_ADMIN_USERNAME/PASSWORD`、`ZHIDA_WORKSPACES_ROOT`、`ZHIDA_RELEASES_ROOT`、`ZHIDA_PORT`）。

## 8. 风险与对策

| 风险 | 对策 |
|---|---|
| pi 包 pre-stable（0.85.x） | 平台只经 SDK 公开面（createAgentSession/ModelRuntime/SessionManager）集成；引擎当黑盒，锁版本 |
| pi 无权限系统，生成代码任意执行 | worker/预览/部署进程全部容器化；容器即边界；workspace 卷隔离 |
| 管理台配置生效链路复杂 | 模型走内置网关每请求读库（零缓存）；设置项 worker 轮询 PG（对齐 smart-build 机制） |
| 多会话并发在单 worker 进程 | v1 每 worker 并发 N 个 AgentSession（N=generation_concurrency 热调）；水平扩展加 worker 副本 |
| 5 泳道并行冲突 | 文件所有权 + contracts 先冻结 + 编排合并；共享文件改动走主线 |
| 依赖原生构建 | 选型全零原生依赖：fastify/drizzle/pg/ioredis/bullmq/zod；node:crypto scrypt |
