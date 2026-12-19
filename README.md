<p align="center">
  <b>NexBuild</b> — 自然语言 → 可预览 → 可发布 的 AI 应用生成平台
</p>

NexBuild 是"妙搭"形态的 AI 应用工厂：用户用自然语言描述需求，平台驱动内置的 [pi](https://pi.dev) 编码引擎在项目工作区内生成完整代码，实时时间线展示生成过程，支持热预览、多轮对话修改与一键发布（版本化、可回滚），并提供完整管理台（用户、模型/供应商、模板提示词、平台设置、配额、发布与审计——配置即时生效）。

生成的应用既可以是纯前端静态站，也可以是**全栈应用**（`frontend/` + `backend/`）：预览同时托管前端与零依赖 Node 后端（`/preview/{id}/api/*`），发布为 `kind:"node"` 制品后由部署器构建每版本镜像并起容器托管运行时，`/apps/{slug}/` 同时服务前端与 `/api/*`，并支持重启、重部署、回滚与下线。平台还提供模板中心、应用市场（可见性/`gallery_enabled`）、源码导出（store-only ZIP）、会话历史/分支复制，以及管理台"发布与运行"的部署管理（容器状态/资源清单/日志/操作记录/漂移自愈）。无 Docker 环境可用 `RUNTIME_MODE=process` 回退到 worker 受管进程。

## 架构

```
browser ──> web (nginx, :3100)
              ├─ /            平台前端 SPA（工作台 + 管理台，React 19 + antd）
              ├─ /api/*       → api (Fastify, SSE 事件流)
              ├─ /preview/*   → api → worker 内的预览托管（前端静态/vite + 后端 api_port，/api/* 反代）
              └─ /apps/*      → api → 应用容器 http://nb-app-{slug}-r{seq}:3000（runtime 网，容器名即 DNS）
            api       packages/platform-server    控制面：鉴权/项目/会话/管理台/发布/部署 API/模板/市场/导出
            worker    packages/platform-worker    生成引擎：BullMQ 消费 → 每会话 spawn `pi --mode rpc`
                                                  → 事件归一化落库 → 预览/发布管线；RUNTIME_MODE=process 时
                                                    回退为受管 node 进程
            deployer  packages/platform-deployer  部署器（唯一持有 docker socket）：Engine API 构建每版本镜像、
                                                  容器生命周期、30s 协调器（漂移检测 → deployment.drift.detected → 自愈）
            postgres:16   redis:7   （PG 为唯一事实源；Redis 仅队列/信号/订阅）

固定网络（compose 显式声明 ipam，不再依赖动态默认 bridge）：
  nexbuild_internal  172.31.240.0/24  internal: true   postgres redis api worker deployer web
  nexbuild_runtime   172.31.241.0/24                  api deployer + 已发布应用容器
                                                      （应用 IPv4 = 172.31.241.<100+hash(projectId)%100>，无宿主端口映射）
```

- 引擎：本仓库即 pi coding-agent monorepo（packages/agent、ai、coding-agent 等），worker 通过 `pi --mode rpc` 子进程驱动，每项目独立工作区与 JSONL 会话（可恢复）。
- 事件：统一时间线词汇（agent.message.delta / agent.tool.* / agent.file.changed / interaction.* / release.*），按会话 sequence 落库，SSE 支持 Last-Event-ID 断线重放。
- 契约：`packages/platform-shared`（PG schema、事件、API DTO、队列载荷）为 server/worker/web 的冻结协调面。
- 设计文档：`specs/zhida/00-architecture.md`（架构基线）、`specs/zhida/02-integration-runbook.md`（集成验证）、`specs/zhida/ws*.md`（工作流规格）。

## 功能一览

| 能力 | 说明 | 入口 |
| --- | --- | --- |
| 生成与时间线 | 自然语言建项目；SSE 实时时间线（消息增量/工具调用/文件变更/发布与运行时事件），`Last-Event-ID` 断线重放 | `POST /api/v1/projects`、`GET /api/v1/conversations/:id/events` |
| 多轮与分支 | 会话续接、模型切换（下一轮生效）、会话列表/复制（按 sequence 分支，记录来源）/归档 | `GET /api/v1/projects/:id/conversations`、`POST /api/v1/conversations/:id/copy` |
| 生成模型来源 | 管理台开关 `generation_model_source`：当前模式（桌面按工号目录参与，顺序由 `NB_MODEL_PRIORITY` 决定）或管理员配置的模型（只用共享/手动供应商，桌面目录完全不参与）；决定生成、模型选择器与新会话默认模型 | `PUT /api/v1/admin/settings`、`/admin/settings` 页面 |
| 模板中心 | 模板=系统提示词+脚手架指令（管理台可改，下一轮生效）；用户侧可选模板建项目并在项目上回显 | `GET /api/v1/templates`、`/templates` 页面 |
| 热预览 | 预览进程直出前端（静态/vite），`/preview/{id}/api/*` 反代后端端口 | `POST /api/v1/projects/:id/preview` |
| 全栈框架应用（默认模板） | 确定性骨架 `react-fullstack`：前端 Vite+React 18+TS+**antd 5**+router+axios，后端 Express+**TypeScript**（预览 tsx / 发布 tsc→dist 纯 node）+ **SQLite**（node:sqlite，DATA_DIR 持久化，数据库页签可浏览）；创建项目时播种骨架，引擎在骨架上写业务 | [40-fullstack-template.md](specs/zhida/40-fullstack-template.md) |
| 轻量全栈 / 静态站 | `fullstack-app`（零依赖 Node 后端约定）与 `web-app`（纯静态单页）模板保留可选；发布清单 `kind:"node"|"static"` | [runbook §A2](specs/zhida/02-integration-runbook.md) |
| 发布与运行时 | 版本化发布/回滚/离线；node 制品由部署器构建镜像并起容器托管（健康就绪、崩溃/漂移自愈），`RUNTIME_MODE=process` 回退为 worker 受管进程（端口 4300-4399） | `POST /api/v1/projects/:id/releases`、`POST /api/v1/releases/:id/{rollback,offline,restart-runtime}` |
| 部署管理 | 每版本一镜像（`nexbuild-app/{slug}:r{seq}`）一容器（`nb-app-{slug}-r{seq}`）；管理台"发布与运行"列出期望/实测状态、健康、容器、镜像摘要、IP/网络、重启次数，详情含资源清单（网络+IP/卷/限额/标签/端口）、日志 tail、操作记录，行内上线/下线/重启/重部署/回滚/删除（可选删卷），漂移自动检测与修复 | `GET /api/v1/projects/:id/deployment`、`/admin/deployments` 各页 |
| 应用访问 | `/apps/{slug}/` 反代应用容器（静态优先，`/api/*` 由运行时镜像内部转发）；容器不在时 503/502 | nginx → api → `nb-app-{slug}-r{seq}:3000` |
| 应用市场 | 项目/发布 `private|public`；市场列出已发布的公开应用，`gallery_enabled` 为总开关 | `GET /api/v1/gallery`、`PATCH /api/v1/projects/:id/visibility`、`/gallery` 页面 |
| 源码导出 | 签名令牌 `downloadUrl` + 零依赖 store-only ZIP 流式下载 | `GET /api/v1/projects/:id/export` |
| 管理台 | 概览/用户/供应商与模型/模板/设置（含 `gallery_enabled`）/发布与运行时状态/用量/审计，配置即时生效 | `/admin` 各页 |

## 快速开始（Docker）

```bash
cd deploy
cp .env.example .env
# 编辑 .env：JWT_SECRET=$(openssl rand -hex 32)，BOOTSTRAP_ADMIN_PASSWORD 必填
docker compose --env-file .env -f docker-compose.yml up -d --build
```

应用基础运行时镜像（`nexbuild-app-runtime:1`，来自 `deploy/app-runtime.Dockerfile`）由部署器在发布时使用；
若 compose 未包含它的构建步骤，先手工构建一次：

```bash
docker build -f deploy/app-runtime.Dockerfile -t nexbuild-app-runtime:1 .
```

打开 `http://localhost:3100`，用引导管理员账号登录 → 管理台配置模型供应商与模型（OpenAI 兼容 / Anthropic 协议）→ 回工作台创建应用。
发布后的应用容器（`nb-app-{slug}-r{seq}`）只接 `nexbuild_runtime` 网、不映射宿主端口，统一经 `/apps/{slug}/` 访问。

无真实模型 Key 时可用内置 mock 供应商做端到端验证：

```bash
docker compose --env-file .env -f docker-compose.yml --profile mock up -d
# 管理台供应商配置：baseUrl http://mock:18099/v1，apiKey mock，模型 mock-model
```

## 本机开发

```bash
npm install --ignore-scripts          # Node >= 22.19（建议 24）
npm run build                         # pi 引擎链
npm run build --workspace @nexbuild/platform-shared
docker compose -f deploy/docker-compose.infra.yml up -d   # 仅 postgres+redis
node scripts/mock-provider.mjs 18099 &                     # 可选：mock 模型
# api / worker / web 启动步骤见 specs/zhida/02-integration-runbook.md
```

端到端验收（36 步：v1 16 步回归基线 + v2 9 步功能补全 + v3 11 步部署管理；需 pg 5433 / redis 6380 与 `nexbuild_e2e` 库）：

```bash
PGPASSWORD=nexbuild psql -h 127.0.0.1 -p 5433 -U nexbuild -d postgres -c 'CREATE DATABASE nexbuild_e2e'
node scripts/e2e-local.mjs            # E2E_VERBOSE=1 看日志，E2E_KEEP=1 保留工作区
```

本机 process 模式没有 deployer，v3 的容器级断言自动跳过（结果行 `skips N`）；无 Docker 环境用 `E2E_SKIP_DOCKER=1`，
本机自起栈如需强制容器级断言用 `E2E_DOCKER=1`；Docker 交付栈用 `E2E_EXTERNAL=1 E2E_API_BASE=http://localhost:3100 …`
（容器级断言全开，含 `docker stop` 漂移演练与网段校验）。详见 [runbook §A3](specs/zhida/02-integration-runbook.md)。

## 包一览

| 包 | 说明 |
| --- | --- |
| **@nexbuild/platform-server** | 控制面 API（Fastify + drizzle/PG + Redis + BullMQ producer + SSE） |
| **@nexbuild/platform-worker** | 生成/预览/发布 worker（BullMQ consumer + pi RPC 驱动） |
| **@nexbuild/platform-deployer** | 部署器（Docker Engine API：每版本镜像构建、容器生命周期、30s 协调器；唯一持有 docker socket） |
| **@nexbuild/platform-web** | 平台前端（React 19 + antd 6：工作台 + 管理台 + 发布与运行） |
| **@nexbuild/platform-shared** | 冻结契约（schema/事件/DTO/队列载荷） |
| @earendil-works/pi-coding-agent | 交互式编码引擎 CLI（生成能力内核） |
| @earendil-works/pi-agent-core | Agent 运行时（工具调用与状态管理） |
| @earendil-works/pi-ai | 多供应商 LLM API（OpenAI/Anthropic/Google…） |
| @earendil-works/chord | 应用组合运行时 |
| 其余 pi 包 | tui / protocol / client / server / telemetry / session-backends / evals |

## 致谢与许可

生成引擎基于 [pi](https://github.com/earendil-works/pi)（Earendil Works, MIT），其原始说明见 [README.pi.md](README.pi.md)。平台层（@nexbuild/*）随本仓库许可（见 LICENSE）。
