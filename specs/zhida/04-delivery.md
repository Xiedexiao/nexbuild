# NexBuild 交付总结（v1 + v2 功能补全 + v3 部署管理，2026-09-16）

> v1 交付见 §1-§5；v2 功能补全（F1-F7）见 §6-§7；v3 部署管理（Docker 部署、固定网段、发布与运行管理台）见 §8。
> 任务书：[10-features-v2.md](10-features-v2.md)（v2）、[20-deployment.md](20-deployment.md)（v3）。

> 目标回溯：① Docker 部署前后端 ② PostgreSQL + Redis ③ 账号登录 ④ 管理台 + 用户前端（配置即时生效）
> ⑤ 平台能力参考 smart-build 且支持发布 ⑥ 代码生成以内置 pi 引擎为准 —— 整体形态对齐飞书妙搭。

## 1. 交付物

| 模块 | 位置 | 说明 |
| --- | --- | --- |
| 控制面 API | `packages/platform-server` | Fastify 5 + drizzle(PG) + ioredis + BullMQ：账号/项目/会话/SSE/管理台/发布/预览代理/apps 静态 |
| 生成引擎 worker | `packages/platform-worker` | BullMQ 消费 → 每会话 `pi --mode rpc` 子进程 → 事件归一化落库 → 预览(vite)/发布(构建+激活) 管线 |
| 平台前端 | `packages/platform-web` | React 19 + antd 6：用户工作台（妙搭式首页/时间线工作台/预览/代码/发布）+ 管理台（概览/用户/模型/模板/设置/发布/用量/审计） |
| 冻结契约 | `packages/platform-shared` | PG schema、事件词汇、API DTO/zod、队列载荷、crypto（密码/AES apiKey） |
| 平台部署器 | `packages/platform-deployer` | v3：Docker Engine API 客户端（无新依赖）——每版本镜像构建（`POST /build`，tar 上下文）、容器生命周期、30s 协调器；**唯一**挂载 docker socket 的组件 |
| 部署 | `deploy/**`、`scripts/dev-*.sh` | docker compose（postgres/redis/api/worker/deployer/web + mock profile）、固定网段 `nexbuild_internal`/`nexbuild_runtime`、app-runtime 基础镜像、nginx 单入口、部署手册 |
| 验证 | `scripts/e2e-local.mjs`、`specs/zhida/**` | 端到端验收脚本（本机/Docker 外部两种模式），v1 16 步 + v2 9 步 + v3 11 步 = 36 步；v1/v2 对应 `10-features-v2.md` §3、v3 对应 `20-deployment.md` §5 |

## 2. 运行方式

```bash
cd deploy && cp .env.example .env     # 填 JWT_SECRET(openssl rand -hex 32) 与 BOOTSTRAP_ADMIN_PASSWORD
docker compose --env-file .env -f docker-compose.yml up -d --build
# 可选：无真实模型 Key 时启用 mock 供应商（管理台配置 baseUrl=http://mock:18099/v1, apiKey=mock, 模型 mock-model）
docker compose --env-file .env -f docker-compose.yml --profile mock up -d
```
入口：`http://localhost:3100`（web nginx；仅此一个宿主端口，pg 5433 / redis 6380 仅绑定回环用于调试）。

## 3. 已验收证据

- **本机端到端（v1 基线）**：`node scripts/e2e-local.mjs` → **PASS**（56 断言，15 步），覆盖：
  登录 → 管理台配置供应商/模型（含连通性测试、密钥掩码）→ 创建项目 → SSE 生成时间线（turn.started / 消息增量 /
  工具事件 / file.changed / turn.completed，序列单调）→ 文件落盘与文件 API → 第二轮会话续接（README.md）→
  **管理台改模型下一轮即生效**（turn model=Mock Model 2）→ 预览启动并经 /preview 反代访问 → 发布构建 →
  `/apps/{slug}/` 可访问 → 回滚 → 下线后 404 → 管理台 API 面（overview/users/models/templates/releases/audits/
  token-usage/settings 形状）→ 注册开关生效（403/201）→ 普通用户隔离（/admin 403、他人项目 404）→ 取消落到终态。
- **Docker 镜像**：`nexbuild-api:dev` / `nexbuild-worker:dev` / `nexbuild-web:dev` 三镜像构建 exit 0（真实代码，非占位）。
- **仓库门禁**：`npm run check` → exit 0（biome 1463 文件、依赖 pin、ts-imports、entry-graphs、shrinkwrap、install-lock、tsgo 0 错、browser-smoke）。
- **单测**：platform-server 175、platform-worker 163、platform-web 类型/构建通过。
- **引擎冒烟**：pi RPC + 平台物化 models.json（内联 apiKey）+ mock 供应商全链路（见 `03-engine-smoke-evidence.md`）。
- **持久性**：queued/running 丢失任务由 60s 周期自愈扫描重投（含真实“ghost consumer 偷任务”场景实测）；取消/孤儿/预算耗尽路径均有事件与可读错误。

## 4. 与 smart-build 的差异（有意简化，留痕）

- 不做蓝图 IR/澄清槽位/确定性编译器：生成由 pi 会话直接驱动，模板=系统提示词+脚手架指令（管理台可改，下一轮生效）。
- 沙箱边界=worker 容器（S0）+ pi 扩展内命令/路径守卫；bubblewrap/多租户强隔离留作后续评估（不在已交付的 v1/v2/v3 范围内）。
- 单租户；无组织同步/计费/连接器市场（见 §6 不在 v2 清单）。
- 发布制品不做每应用 Docker 镜像（v2 以 node 运行时托管替代，理由见 §6）。

## 5. 已知限制

- 预览为进程式沙箱（静态/vite 前端 + 零依赖 Node 后端双端口），无 per-lease 强隔离；三镜像为单机 compose 拓扑。
- `pi` RPC 的 extension_ui_response 走 RpcClient 私有 stdin 桥（已注释并锁定 pi 0.85.1）；pi 升级需回归该点。
- node 运行时为 worker 受管子进程：端口池 4300-4399（`RELEASE_PORT_MIN..MAX`），崩溃/健康失败自愈重启上限 2 次；
  超出上限或 worker 重启期间应用短暂不可用（reconcile 自愈重启，不阻塞 worker 启动）。
- 浏览器级自动化（Playwright）未纳入门禁，前端交互由 API 级验收 + 人工浏览覆盖。

## 6. v2 功能补全（F1-F7，2026-09-15）

> 任务书：[10-features-v2.md](10-features-v2.md)；契约（冻结并 rebuild）：platform-shared 新增
> `projects.visibility/published_at`、`releases.visibility/runtime_state/runtime_port/runtime_pid/runtime_error`、
> `conversations.source_conversation_id/copied_from_sequence/archived_at`、`gallery_enabled` 设置键、
> `TemplateOptionDto/GalleryAppDto/ConversationSummaryDto/ExportDto`、`release.runtime.*` 与
> `project.visibility.changed` / `conversation.copied` 事件。

| # | v1 缺口 | v2 交付 |
| --- | --- | --- |
| F1 | 生成应用只能是纯前端静态站 | **全栈模板**：`frontend/` + `backend/` 工作区约定（`PORT` 环境变量、`GET /health/live`）；预览同时起前端（`web_port`）与后端（`api_port`） |
| F2 | 发布只做静态制品，node 制品仅预留字段 | **node 制品发布与运行时托管**：清单 `{kind:"node",staticDir,serverDir,entry,startCommand}` → worker 受管进程（端口 4300-4399、健康就绪、崩溃重启、worker 重启 reconcile 自愈）→ `/apps/{slug}` 同时服务前端与 `/api/*` |
| F3 | 用户端无模板概念 | **模板中心**：`GET /templates`（TemplateOptionDto）+ 首页模板选择 + `/templates` 页面 |
| F4 | 发布无可见性、无应用市场 | **可见性 + 应用市场**：项目/发布 `private|public`、`PATCH /projects/:id/visibility`、`GET /gallery`（GalleryAppDto）+ `/gallery` 页面 + `gallery_enabled` 开关 |
| F5 | 无法导出源码 | **源码导出**：`GET /projects/:id/export`（签名令牌 `downloadUrl`）+ 零依赖 store-only ZIP 流式下载 |
| F6 | 单会话，无会话历史/分支 | **会话管理**：`GET /projects/:id/conversations`、复制（按 sequence 分支，记录 `source_conversation_id/copied_from_sequence`）、归档、模型独立选择 |
| F7 | 运行时无管理动作 | **运行时运维**：`POST /releases/:id/restart-runtime`、回滚切换运行时、离线停止运行时、worker 重启自愈、管理台展示 `runtime_state/port/error` |

### 不在 v2（沿用 v1 理由）

- 蓝图 IR/澄清槽位/确定性编译器：生成由 pi 会话直接驱动已满足当前形态，收益不足以支撑编译器长期维护成本。
- 连接器市场、组织同步、计费结算：单租户形态，等外部集成需求（SSO/计费）明确后再评估。
- 每应用 Docker 镜像发布：当前 node 制品运行时托管已覆盖"发布可运行全栈应用"；镜像化需要 worker/部署器持有
  docker socket，与 `00-architecture.md` §10 沙箱基线冲突，留作独立评估（含独立 deployer 服务方案）。
- 待评估的增量功能（尚未纳入任何任务书）：应用市场"复刻公共应用到我的工作区"（remix/copy-on-write）、
  提示词参考附件上传（图片/文档 → 工作区资产并在提示中引用）、通知/待办。以上均为新增能力而非未完成项。
- 每应用 Docker 镜像发布：node 运行时托管已覆盖"发布可运行全栈应用"；镜像化需 worker 持有 docker socket，
  与 §10 安全基线冲突，留 v3 评估。

> 上述"留 v3"两项已在 v3 落地：镜像化由**独立部署器**（持有 socket，api/worker 依旧无 socket）实现，
> 网段固定与部署管理见 §8；与此同时 `RUNTIME_MODE=process` 保留为无 Docker 环境的显式回退。

## 7. v2 验收（L5 端到端）

- **命令**：`node scripts/e2e-local.mjs`（本机：pg 5433 / redis 6380 / mock 18099，先建 `nexbuild_e2e` 库）；
  Docker 交付栈：`E2E_EXTERNAL=1 E2E_API_BASE=http://localhost:3100 E2E_PROVIDER_BASE_URL=http://mock:18099/v1 E2E_ADMIN_USER=… E2E_ADMIN_PASS=… node scripts/e2e-local.mjs`。
- **步数与断言**：25 步（v1 16 步回归基线 + v2 9 步），逐条对应 [10-features-v2.md](10-features-v2.md) §3
  的 6 项（①全栈链路 ②模板 ③可见性/市场 ④导出 ⑤会话 ⑥回归），断言明细见
  [02-integration-runbook.md](02-integration-runbook.md) §A/§A2。
- **全栈场景触发**：mock provider 对最后一条 user 消息匹配 `全栈|后端|接口|API` 时，一轮写
  `frontend/index.html` + `backend/server.js` + `backend/package.json` + `README.md`；否则走 v1 静态站路径。
- **证据（2026-09-15 定版，orchestrator 集成运行）**：
  - 本机：`node scripts/e2e-local.mjs` → **E2E RESULT: PASS，25 步 / 125 断言 / 退出码 0**；
  - Docker 交付栈：`E2E_EXTERNAL=1 E2E_API_BASE=http://localhost:3100 E2E_PROVIDER_BASE_URL=http://mock:18099/v1 …` →
    **E2E RESULT: PASS，120 断言 / 退出码 0**（栈为 v2 镜像，migration 0002 自动应用，`/templates` 返回 2 个模板、
    settings 9 键、overview 含运行时计数）；
  - 仓库门禁：`npm run check` → **exit 0**（biome 1496 文件、依赖 pin、ts-imports、entry-graphs、shrinkwrap、
    install-lock、tsgo 0 错、browser-smoke）；单测 platform-server 224+、platform-worker 259、platform-web 构建通过；
  - 前端 chunk 校验：`user-*.js` 含 模板中心/应用市场/导出源码/复制会话/重启运行时/含后端，`admin-*.js` 含 运行中运行时/开启应用市场。
- **集成期修复的三处真实缺陷（e2e 发现）**：
  1. **取消/领取竞态**（worker）：`UPDATE nb_turns SET state='running'` 无条件覆盖了 API 已终结的 cancelled 轮次，
     使该用户配额被永久占用（429 QUOTA_EXCEEDED）。修复：条件领取（`WHERE state='queued'`，0 行即跳过）、
     领取后 cancel 探测、自愈扫描重投前先 `state='queued', finished_at=NULL`；服务端配额与"会话忙"判定增加
     `finished_at IS NULL` 防御（L1 修复 + 259 测试；orchestrator 服务端加固）。
  2. **导出下载 401**（server）：下载路由同时要求 Bearer 与签名 token，而浏览器 `<a download>` 无法携带
     Authorization → UI 下载必失败。修复：改为纯签名 URL（HMAC + 5 分钟 + 项目绑定，审计记 token 用户），
     auth 豁免按后缀 `/export/download` 放行。
  3. **e2e 可重跑性**：外部模式复用了已存在的 mock 供应商（409）→ 改为幂等复用/更新；建项目即占用"单活跃轮次"
     配额 → 步骤间先 drain 该轮次；预览租约未释放会占满配额 → 脚本结束时逐个 `POST /previews/:id/stop`。
- **分泳道可定位**：v2 断言按端点独立报告，缺路由（404）只记 FAIL 不抛异常，后续步骤继续执行 —— 便于在部分泳道未合并时
  得到"哪条断言被哪个端点阻塞"的清单，而不是一次中断。正/负控制：契约满足时 25 步全 PASS（退出码 0）；
  把 v2 端点全置 404 时输出精确 FAIL 列表且退出码 1。

## 8. v3 部署管理（Docker 部署 + 固定网段 + 发布与运行，2026-09-16）

> 任务书：[20-deployment.md](20-deployment.md)；契约（冻结并 rebuild）：`platform-shared` 新增
> `nb_deployments` / `nb_deployment_operations`、`QUEUE_DEPLOY`、`DeploymentJob`、
> `DeploymentDto/DeploymentOperationDto/DeploymentResourcesDto/DeploymentLogsDto`、`deploymentActionRequest`、
> `deployment.*` 事件、`PLATFORM_{INTERNAL,RUNTIME}_{NETWORK,SUBNET}`、`DEPLOYMENT_*` 枚举、`APP_RUNTIME_PORT/HEALTH_PATH`。

### 8.1 起因与解法

| # | v2 缺口 | v3 交付 |
| --- | --- | --- |
| G1 | 发布只在 worker 容器里跑进程，没有真正的 Docker 部署 | **每版本一镜像一容器**：deployer 用 Engine API 构建 `nexbuild-app/{slug}:r{seq}`，建容器 `nb-app-{slug}-r{seq}`，健康就绪后写 `observed_state/health/container_*` |
| G2 | compose 网段动态分配（实测 `nexbuild_default 172.51.7.0/24`，重建会变） | **固定网段**：`nexbuild_internal`/`nexbuild_runtime` 显式 `ipam.config.subnet`（可经 `NB_*_SUBNET` 覆盖）；应用容器地址由 docker IPAM 从 runtime 段动态取，`network_alias` 回写容器名 |
| G3 | 管理台没有"发布与运行"（容器状态/资源/日志/操作/协调/漂移） | 用户侧 `GET /projects/:id/deployment`，管理台 `/admin/deployments` 列表 + 详情（资源清单/日志 tail/操作记录）+ 行内动作（上线/下线/重启/重部署/回滚/删除） |

### 8.2 固定网络（不再依赖默认 bridge）

| 网络 | 网段 | 成员 | 说明 |
| --- | --- | --- | --- |
| `nexbuild_internal` | `172.31.240.0/24` | postgres / redis / api / worker / deployer / web | `internal: true`（无出网） |
| `nexbuild_runtime` | `172.31.241.0/24` | api（反代路径）/ deployer / 已发布应用容器 | 应用只接这一张网，容器名即 DNS 别名，无宿主端口映射 |

- 应用容器 IPv4：由 docker 的 IPAM 从 `nexbuild_runtime` 动态分配（容器规格不带 `IPAMConfig`）；`network_alias` 存容器名，
  实际地址在资源视图里实时读取。**同时在线应用数的上限 = 该网段容量**（默认 /24 ≈ 253，`NB_RUNTIME_SUBNET` 可放宽到 /16 ≈ 65533）。
  （原"按项目确定性分配 `172.31.241.<100 + hash(projectId) % 100>`、冲突顺延"已删除：它把发布数量钉死在一个 /24，
  而 api 反代始终按容器名解析，地址从未参与路由。）
- 平台容器都只在 internal 网上（web 是唯一宿主入口 `:3100`）；只有 deployer 挂载 docker socket（api/worker 依旧无 socket）。
- 应用容器安全基线：非 root、只读根 + `tmpfs /tmp`、`cap_drop ALL`、`no-new-privileges`、`restart: unless-stopped`、
  限额默认 cpus=0.5 / mem=512m / pids=256（管理台可调）、健康检查 `GET :3000/health/live`、仅平台命名卷
  `nb-app-{projectId8}-data:/data`。

### 8.3 每版本一镜像一容器

1. 基础运行时镜像 `nexbuild-app-runtime:1`（`deploy/app-runtime.Dockerfile`：node:24-alpine + `serve.mjs`，
   静态资源服务 + 可选子进程后端 + `GET /health/live`，`APP_RUNTIME_PORT=3000`）。
2. 每版本镜像：`FROM nexbuild-app-runtime:1` + `COPY static/ /app/static` + `COPY server/ /app/server`，
   由 deployer 经 Docker Engine API 构建（tar 上下文，无新依赖），tag `nexbuild-app/{slug}:r{seq}`（`{slug}` 已按 Docker
   命名规则小写化；`nexbuild-app:{slug}:r{seq}` 双冒号形式不是合法 reference），记录 `image_digest`。
3. 发布流程（worker）：构建制品 → 激活 release（DB 事务）→ 写 `desired_state='online'` + `active_release_id` →
   入队 `QUEUE_DEPLOY`（`DeploymentJob{action:"deploy"}`）→ deployer 拉镜像/建容器/健康就绪 → 回写实测态 + `deployment.*` 事件。
4. 动作：回滚 = 切换 `active_release_id` + `deploy`；下线 = `desired_state='offline'` + `stop`；重启 = `restart`；
   重部署 = `redeploy`（同镜像重建）；删除 = `remove`（默认留卷，`purgeVolume=true` 才删卷）。
   全部动作写 `nb_deployment_operations`（queued→running→succeeded|failed）+ 审计；幂等键必填，已有 queued/running 操作时 409。
5. 协调器（deployer 内，30s）：比对 `desired_state` 与 Docker 实测 → 漂移写 `deployment.drift.detected` 并修复，
   `observed_state/health` 回写；**不接管**没有 `com.nexbuild.managed=true` 标签的容器。
6. 进程模式保留为显式回退：`RUNTIME_MODE=process`（无 Docker 环境/CI），默认 `docker`。

### 8.4 API 面

| 端点 | 说明 |
| --- | --- |
| `GET /projects/:id/deployment` | 用户侧 `DeploymentDto`（desired/observed/health/drift/container/image/network/volume/url） |
| `POST /projects/:id/deployment/actions` | 同 payload（owner 或 admin） |
| `GET /admin/deployments?limit&offset` | `{items,total}`：应用、版本、期望/实测状态、健康、容器名、镜像摘要、IP/网络、重启次数、最近协调 |
| `GET /admin/deployments/:id` · `/resources` · `/logs?tail=200` · `/operations` | 详情、实时 Docker 清单（网络+IP/卷/限额/标签/端口）、日志 tail、操作记录 `{items,total}` |
| `POST /admin/deployments/:id/actions` | 同 `deploymentActionRequest`（admin） |
| `/apps/{slug}/*` | 反代 `http://{containerName}:3000`（runtime 网）；容器不在时 503 `APP_OFFLINE`（desired=offline）或 502 |

### 8.5 v3 端到端验收（L5）

- **命令**：
  - 本机：`node scripts/e2e-local.mjs`（process 模式自动跳过容器级断言；`E2E_SKIP_DOCKER=1` 显式跳过，
    `E2E_DOCKER=1` 在本机自起栈上强制容器级断言）；
  - Docker 交付栈：`E2E_EXTERNAL=1 E2E_API_BASE=http://localhost:3100 E2E_PROVIDER_BASE_URL=http://mock:18099/v1
    E2E_ADMIN_USER=… E2E_ADMIN_PASS=… node scripts/e2e-local.mjs`。
- **步数与断言**：v3 定为 37 步（v1 16 + v2 9 + v3 12），v3.5 缺陷修复轮再加 5 步（步 38-42，逐条对应
  [30-defect-backlog.md](30-defect-backlog.md) 验收节）共 **42 步**；v3 12 步逐条对应 [20-deployment.md](20-deployment.md) §5 的 7 项：
  网络固定（33）、镜像与容器资源（27）、服务可用（29/30/36）、操作链路（29/30/34/35/36）、协调器（32）、
  管理台 API 形状与 403（26-28/31）、存储隔离（37）、回归（前 25 步在两种模式下全绿）。断言明细见
  [02-integration-runbook.md](02-integration-runbook.md) §A3。
- **分泳道可定位**：v3 断言按端点独立报告，缺路由（404）只记一次 FAIL 且依赖它的断言转 SKIP（结果行 `skips N`），
  便于在部分泳道未合并时得到"哪条断言被哪个端点阻塞"的清单，而不是一次中断。
- **证据（2026-09-16）**：
  - **本机 process 模式（§5.7 回归，已定版）**：`E2E_PG_PORT=15438 E2E_REDIS_PORT=16385 E2E_MOCK_PORT=18099 node scripts/e2e-local.mjs`
    → **E2E RESULT: PASS，37 步 / 130 PASS / 0 FAIL / 14 SKIP / 退出码 0**（日志 `/tmp/d5-local-final.log`）；步 1-25 全绿
    （v1+v2 回归基线），步 26-37 按 §5.1 规则 SKIP（`self-spawned local variant runs api/worker without a deployer`——
    process 模式不创建 `nb_deployments` 行，容器级断言无对象可断言）。脚本自起的 api/worker 显式设置
    `RUNTIME_MODE=process`（`E2E_DOCKER=1` 时改回 `docker`），因此 process 回退路径是被真实验证过的托管模式。
  - **Docker 交付栈（修复过程留档）**：集成期共发现并修复 5 处真实缺陷（明细见
    [20-deployment.md](20-deployment.md) §5.1）：① `nb_deployments.container_name` 永不落库（`deploy/processor.ts`）
    → `/apps` 全 503、`/resources` 空、`/logs` 0 行（现场 `/tmp/d5-docker-red-partial.log`）；② 应用运行时
    `backend.ready` 只由 `/health/ready` 刷新而健康门用 `/health/live` → 全栈 `/api/*` 永久 503
    `APP_BACKEND_UNAVAILABLE`；③ 协调器"容器被停"修复路径不发 `deployment.drift.detected`；④ uuidv7 前 8 hex 目录命名
    撞车导致应用共享 `/data`；⑤ `dockerSafeSlug` 未按 Docker 仓库名文法归一化 → slug 含 `-_`/`-__` 时镜像 tag 非法
    （现场 `/tmp/d5-docker-delivery.log`，38 FAIL）。修复前功能判定与修复后定版分别为
    `/tmp/d5-docker-final2.log`（36 步 / 5 FAIL：②③）与 `/tmp/d5-docker-delivery.log`（37 步 / 38 FAIL：⑤）。
  - **Docker 交付栈（最终交付证据，2026-09-16 定版）**：`E2E_EXTERNAL=1 E2E_API_BASE=http://localhost:3100
    E2E_PROVIDER_BASE_URL=http://mock:18099/v1 E2E_ADMIN_USER/PASS=<deploy/.env> node scripts/e2e-local.mjs`
    → **E2E RESULT: PASS，37 步 / 230 PASS / 0 FAIL / 0 SKIP / 退出码 0**（日志 `/tmp/d5-docker-delivery2.log`；
    此前一轮阻塞运行留档 `/tmp/d5-docker-delivery.log`）。逐项证据：
    - **网络固定**：`docker network inspect nexbuild_internal --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}'` →
      `172.31.240.0/24`（`internal=true`）；`nexbuild_runtime` → `172.31.241.0/24`；步 33 另断言应用容器只挂
      `nexbuild_runtime`、`ReadonlyRootfs=true`、无宿主端口绑定（`PortBindings={}`）、标签 `com.nexbuild.managed=true`。
    - **容器与部署**（`docker ps`，运行中抓取）：`nb-app-e2e-a-3gqbf6zq-r1` / `nb-app-e2e-b-vhbadasy-r1`（`Up (healthy)`，
      `ports=3000/tcp` 仅容器内端口）+ 7 个平台服务（api/worker/deployer/web/postgres/redis/mock，均 healthy；
      `nexbuild-deployer-1` 是唯一持有 docker socket 的容器）。步 26/27 断言部署行 running+healthy、容器名、镜像摘要、
      标签、限额 `cpus=0.5 memoryMb=512 pids=256`、`/data` 宿主 bind、IP ∈ `172.31.241.0/24`。
    - **操作链路**：步 29 restart（容器 id `f0925d6c…→…` 变化）、步 30 redeploy（新容器 id，`/apps` 200）、
      步 34 offline（desired=offline / observed=stopped / `/apps` 503）、步 35 remove（容器消失 → 宿主目录保留 →
      `purgeVolume=true` 删除宿主目录）、步 36 回滚（r1 静态站 → 全栈 turn → r2 node 制品 `artifactKind=node` →
      `deploy(releaseId=r1)` → 收敛回 r1 → `/apps` 内容切回静态标记、r2 后端不再服务）。
    - **协调器漂移时间线**（步 32 手工 `docker stop nb-app-e2e-cbvusktq-r2` 后的真实事件，DB 直读）：
      `deployment.drift.detected {desired:online, observed:stopped, detail:"容器未运行（exited），按期望状态自动启动"}`
      → `deployment.reconciled {action:"start", detail:"容器已停止，自动启动"}` → `observed_state.changed → running`；
      步 32 断言为「退化 → drift 事件 → 150s 内自愈 running/healthy」三项全绿。
    - **存储模型与隔离**：`deploy/data/apps/<sha256(projectId)[:16]>`（步 37：两个 id8 前缀相同 `01a0a826` 的项目目录
      `12e1c83c47529dad` 与 `8d88f18a3ec63bbd` 互不相同，各自 `docker inspect` 的 `/data` bind Source 与 DTO 一致）；
      **零 Docker 卷**：`docker volume ls | grep -E 'nexbuild|nb-app'` → `0`（步 35 另断言 `no docker-managed app
      volumes exist`）。镜像 tag 归一化（deploy/README 第 113 行同源）：slug 全小写并把所有非法段折叠为单个 `-`
      （`e2e-_V-M5-3Y → e2e-v-m5-3y`，空 → `app`），deployer 侧按 Docker 仓库名文法前置校验引用。
    - **管理台 API 面**：步 31 `GET /admin/deployments`、`/:id`、`/resources`、`/logs`、`/operations` 的 `{items,total}`
      与 `limit=1`/`offset=total` 边界，以及 7 项非管理员/非 owner 403 全绿；步 28 日志 tail 100 有内容且
      `truncated` 为布尔。
    - **回归**：步 1-16（v1）+ 17-25（v2）在 docker 交付栈与 process 模式下均全绿；`RUNTIME_MODE=process` 回退路径
      由本机变体独立验证（130 PASS / 0 FAIL / 14 SKIP）。
    - **修复过程留档**：isolated 前缀撞车运行 `/tmp/d5-docker-delivery.log`（38 FAIL，slug 归一化）与更早的
      `/tmp/d5-docker-red-partial.log`、`/tmp/d5-docker-final2.log` 记录了第 1-5 号缺陷的现场；修复后两条链路
      （本机 + Docker）均为 0 FAIL。
  - **仓库门禁**：以 orchestrator 的 `npm run check` exit 0 为准（本 lane 未改 packages/**）。
- **docker 模式的断言口径（已批准；脚本内按模式分支，process 路径行为逐字不变）**：
  1. `nb_releases.runtime_state/runtime_port/runtime_pid` 是 process 模式的记账字段（docker 模式 worker 写 null，
     容器状态归 `nb_deployments`），故 v2 的 `runtimeState=running|stopped` 与 `release.runtime.started` 断言在
     docker 模式改用「部署行 running/healthy + `/apps` 200」等价证据；
  2. `DeploymentResourcesDto.ports` 来自 Docker `NetworkSettings.Ports`，列的是镜像 EXPOSE 的容器端口（无宿主绑定时
     也存在 `3000/tcp`），宿主端口绑定改由 `docker inspect .HostConfig.PortBindings` 断言；
  3. 动作接口单部署串行（并发命令 409），脚本在每个动作前等待「无 queued/running 操作」；容器级副作用（停容器/
     删卷）是异步的，脚本轮询 `docker inspect|volume inspect|ps` 直到生效再断言；
  4. `POST /releases/:id/offline|restart-runtime` 在 docker 模式不再等价于容器下线/重启（release 级路由只清
     `projects.active_release_id`，容器起停由部署动作 `stop|restart|redeploy` 承担）；v1/v2 的「offline 后 /apps 404」
     在 docker 模式放宽为 503/404（「不再对外服务」），容器停机由 v3 步 34 断言。该差异已作为集成项报给
     orchestrator，重跑后与 [20-deployment.md](20-deployment.md) §5.1 一并收敛。

### 8.6 浏览器级全链路实测（F2，headless Chromium/CDP，2026-09-16）

- **结论：21/21 段全部通过，platform-web 零缺陷**。登录 → 首页（模板选择/模板中心/应用市场导航）→ 选全栈模板创建 →
  时间线流式（助手气泡/工具行/文件 chips/完成卡）→ 预览 tab（启动 → iframe 渲染 + 含后端徽标）→ 数据库 tab
  （文件列表 + JSON 预览）→ 发布弹窗（可见性 radio，构建中→线上）→ 发布行部署徽标"运行中" → 访问走 `nb_access`
  令牌 URL（应用渲染 + `/apps/{slug}/api/hello` 200 JSON + **匿名直访 401**）→ 顶栏可见性切公开 → 应用市场出现卡片 →
  管理台"发布与运行"（6 行、4 筛选、动作可用性态、详情抽屉三页签）→ 漂移筛选 + `q` 搜索 → 概览部署卡 →
  用户/模型/模板/设置页 → 我的预览抽屉（列出+停止）→ 会话归档/含已归档/恢复。
- 前任 agent 报告的"UI 失败"全部证伪为**驱动侧 antd v5 旧选择器**（实装 antd 6.6.4：Modal=.ant-modal-container、
  Drawer=.ant-drawer-content-wrapper、Select=.ant-select-content 等）；驱动加固后单次浏览器启动跑完 21 段零冻结。
- 实测产出两个平台侧修复（均已完成）：B9 mock-provider 前端 `fetch("/api/hello")` 绝对路径在子路径部署下 404 →
  改相对路径；B10 首发后 30-60s 内 `drift=true`（lastReconciledAt=null）导致发布页假红标 → 服务端首观测 90s
  宽限抑制（`deploymentDrift` 带 context，+4 测试）。
- 证据：`/tmp/e3-f2/run-c.log`（终轮）、`/tmp/e3-f2/out/`（35 张分步截图 + findings JSON）、驱动 `/tmp/e3-f2/cdp2.mjs`。

### 8.7 v3.5 缺陷修复轮验收（E5 端到端证据）

> 任务书：[30-defect-backlog.md](30-defect-backlog.md)（P0 B1/B2、P1 B3-B8）；E5 扩展 `scripts/e2e-local.mjs`
> 第 38-42 步（步 38 可见性矩阵、步 39 `GET /previews` 列表+停止、步 40 会话归档/恢复、步 41 管理台 `q` 搜索、
> 步 42 条件性出网），逐条映射见 [02-integration-runbook.md](02-integration-runbook.md) §A4。
> E3（D4）的浏览器实测记录按 backlog 要求另见 §8.6（E3 负责填写）。

- **本机 process 模式（E2 端点已在重建后的 dists 中生效，先于 Docker 镜像定版跑通）**：
  `E2E_PG_PORT=15438 E2E_REDIS_PORT=16385 E2E_MOCK_PORT=18099 node scripts/e2e-local.mjs`
  → **E2E RESULT: PASS，42 步 / 180 PASS / 0 FAIL / 14 SKIP / 退出码 0**（日志 `/tmp/d5-v35-local-final.log`）；
  步 38（private 匿名 401 → `/app-access` 令牌 URL 200 + `Set-Cookie nb_app_access` → 仅 Cookie 200 → public 匿名 200 →
  复原 private 再 401）、步 39（`GET /previews` n=2 含 projectName/state，经列表停止 → stopped）、步 40（archive →
  includeArchived=1 → unarchive → 默认列表恢复、archivedAt 清空）、步 41（`q` 命中数=1 且逐行匹配，负例空页）全绿；
  步 42 按本机变体规则 SKIP（无 worker 容器）。另：B2 生效后 v1/v2 中"匿名访问自己发布的应用"的既有断言改为
  **先置 public 再断言**（private 路径由步 38 覆盖），process 模式下 `/resources`/`/logs` 因无 deployer 服务
  由 FAIL 改为带原因的 SKIP（B7 让 process 也写部署行后才有这条路径）。
- **Docker 交付栈定版（全部修复镜像上线后，orchestrator 执行，2026-09-16 13:22）**：
  `E2E_EXTERNAL=1 E2E_API_BASE=http://localhost:3100 E2E_PROVIDER_BASE_URL=http://mock:18099/v1 E2E_ADMIN_USER/PASS=deploy/.env node scripts/e2e-local.mjs`
  → **E2E RESULT: PASS，42 步 / 267 PASS / 0 FAIL / 0 SKIP / 退出码 0**（日志 `/tmp/d5-docker-v35-final.log`）。
  - 步 42 出网：`nexbuild-worker-1 reaches registry.npmjs.org (code=0 out=HTTP 200)`（B1 ✅）；
  - 步 38 可见性矩阵：private 匿名 401（AUTH_REQUIRED）→ app-access 令牌 URL 200 + Set-Cookie → 仅 Cookie 200 →
    public 匿名 200 → 复原 private 401（B2 ✅）；
  - 步 39 `GET /previews`（含 projectName，经列表停止）（B4 ✅）；步 40 archive→includeArchived→unarchive（B5 ✅）；
  - 步 41 `q` 过滤 deployments/releases + 负例（B6 ✅）；步 37 存储隔离（同 id8 前缀 → 不同 sha256 目录）✅；
  - B7/B8 另行覆盖：B7 = worker 307 测试 + process 变体本机全绿；B8 = express@4.22.3 全链路冒烟
    （预览 npm install → `/preview/{id}/api/hello` express JSON → 制品含 `server/node_modules/express` →
    硬化容器 `--read-only --cap-drop ALL` 下 `/api/hello` 200），日志见 F1 报告。
  - 本轮镜像：api/worker 重建并 recreate（含 B7/wart/B10/F1 修复），mock 容器重启加载 B9 修复，web 为 D4 阶段1 构建
    （F2 证实与 src 行为一致，无需重建），deployer 维持 5a920b6598f2 后续 slug 修复版。

### 8.8 与 v2 的关系

- v2 的 `RUNTIME_MODE=process` 路径与全部 25 步回归断言保持不变（docker 模式为默认，process 为显式回退）。
- v2 的 `POST /releases/:id/restart-runtime|rollback|offline` 仍然可用：docker 模式下它们只改期望态/激活版本，
  容器起停由 deployer 执行；`/apps/{slug}` 的对外契约（静态直出 + `/api/*`）不变。

## 9. v4 全栈框架模板（React + TypeScript 后端 + SQLite，2026-09-16）

> 任务书：[40-fullstack-template.md](40-fullstack-template.md)。用户要求：生成应用默认包含前后端完整框架——
> 前端 React + 成熟开源组件库，后端 TypeScript，持久化 SQLite。

### 9.1 交付

| 项 | 内容 |
| --- | --- |
| 确定性骨架 | `packages/platform-worker/skeletons/react-node-sqlite/`：前端 Vite 6 + React 18.3 + TS + **antd 5** + react-router 6 + axios + dayjs（含 Home 仪表盘与 Tasks CRUD 示范页）；后端 Express 4 + **TypeScript**（CJS；预览 `tsx src/server.ts`，发布 `tsc → dist` 后 `node dist/server.js`）+ **node:sqlite**（Node 24 内置，免原生编译）；全依赖精确 pin（过仓库 pinned-deps 门禁） |
| 播种 | 模板 `skeleton_key` 非空且工作区为空 → 首轮前拷贝骨架 + `agent.progress.updated{step:"scaffold"}`；提示词追加骨架约定段（业务写在哪、禁改构建配置、DATA_DIR 语义） |
| 数据 | `src/db.ts`：`DATA_DIR`（发布容器固定 `/data`，deployer 注入且应用不可覆写）→ 未设时 `backend/data/app.db`（预览态，落在工作区 → "数据库"页签可直接浏览表/行） |
| 发布 TS 分支 | backend 有 tsconfig+build script → 全量 install → `npm run build` → 制品 `server/{dist,package.json,生产 node_modules}`（tsx/typescript 不进制品）→ manifest `startCommand=node dist/server.js`（`deriveCompiledStartCommand` 从 scripts.start 推导，兜底冻结约定） |
| 模板种子 | `react-fullstack`（skeleton=react-node-sqlite）；**新装默认模板**（DEFAULT_SETTINGS 与 seed 同步翻转）；存量库经管理台设置切换 |
| 管理台 | 模板表单/表格新增 `骨架` 字段（skeletonKey） |
| 基础设施 | compose：worker npm 缓存持久化 `deploy/data/npm-cache`（antd 体量二次安装秒级）；应用容器 env 固定 `DATA_DIR=/data`（sanitize 后钉死，测试防覆写） |

### 9.2 验收（步 43，重步骤；E2E_SKIP_HEAVY=1 可跳）

骨架播种 → 预览真实 `npm install`（react+antd，≤12min）→ vite dev 页面 + `/preview/{id}/api/tasks` CRUD（SQLite 写读）→
发布（vite build + tsc）→ 容器 `/apps/{slug}/` 构建版 React 页 + `/api/tasks` → POST 建任务 → `deploy/data/apps/{hash16}/app.db`
出现且数据页签 API（files/sqlite/rows）可读 → 双变体（process/docker）均跑。
- 骨架级证据（G1 scratch）：backend install→tsx 启动→CRUD→`tsc`→**纯生产依赖跑 dist**（无 tsx）✓；frontend `vite build` ✓；
  worker 319 测试（+12 骨架契约测试：pin 自检/播种/派生命令/资产约定）。
- **Docker 交付栈定版（2026-09-16 17:0x，第七跑）**：`E2E_EXTERNAL=1 E2E_API_BASE=http://localhost:3100 …`
  → **E2E RESULT: PASS，43 步 / 295 PASS / 0 FAIL / 0 SKIP / 退出码 0**（日志 `/tmp/e2e-v4-docker7.log`）。
  重步骤关键断言：预览 ready（真实 npm install react+antd+express）→ vite dev 页 200（marker=true）→
  `/preview/{id}/api/tasks` GET 200 空表 + POST 建任务 + 列表回读 → 发布（vite build + tsc）active/node →
  部署 running/healthy → `/apps/{slug}/` 构建版 React 页（assets/ 引用）→ `/apps/{slug}/api/tasks` POST 201 →
  `data/files` 列出 app.db（source=volume，即 `deploy/data/apps/{hash16}/`）→ `data/sqlite` tables=tasks →
  `data/sqlite/rows` 读回创建的任务（预览与线上两条记录均在各自库中验证）。
  前六跑实捕并修复 7 个缺陷（B11/B12 + devDeps/mock 关键词/allowedHosts/tsx PATH/manifest 接线，见
  [30-defect-backlog.md](30-defect-backlog.md) v4 节），全部有回归测试钉死。
- **本机 process 变体定版（2026-09-16 17:1x）**：`E2E_PG_PORT=15438 E2E_REDIS_PORT=16385 E2E_MOCK_PORT=18099 node scripts/e2e-local.mjs`
  → **E2E RESULT: PASS，43 步 / 207 PASS / 0 FAIL / 14 SKIP / 退出码 0**（日志 `/tmp/e2e-v4-local2.log`）。
  14 个 SKIP 全部为"无 deployer 的 process 变体"文档化规则项（容器级断言）；重步骤 43 在 process 模式同样全过
  （tsx 预览 + tsc 发布 + B7 部署行 + data/sqlite 链路）。
- 单测/门禁：server 327 · worker 320 · deployer 115 · web tsc/biome/build 绿 · 根 `npm run check` 退出码 0（1567 文件）。
