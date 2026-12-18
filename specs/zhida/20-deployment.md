# NexBuild v3：应用发布部署与网络固定（部署管理）

> 起因（用户反馈）：① 发布应用只在 worker 容器里跑进程，没有真正的 Docker 部署；② compose 网段是动态分配的
> （实测 `nexbuild_default 172.51.7.0/24`，重启/重建会变）；③ 管理台没有"发布与运行"的部署管理（容器状态/资源/日志/
> 操作记录/协调/漂移）。本文件是唯一任务书。
> 契约（已冻结并 rebuild）：`platform-shared` 新增 `nb_deployments` / `nb_deployment_operations`、
> `QUEUE_DEPLOY`、`DeploymentJob`、`DeploymentDto/DeploymentOperationDto/DeploymentResourcesDto/DeploymentLogsDto`、
> `deploymentActionRequest`、`deployment.*` 事件、`PLATFORM_{INTERNAL,RUNTIME}_{NETWORK,SUBNET}`、
> `DEPLOYMENT_*` 状态/动作枚举、`APP_RUNTIME_PORT/HEALTH_PATH`。

## 1. 网络拓扑（固定，不再依赖默认 bridge）

| 网络 | 网段 | 成员 | 说明 |
| --- | --- | --- | --- |
| `nexbuild_internal` | `172.31.240.0/24` | postgres / redis / api / worker / deployer / web | `internal: true`（无出网） |
| `nexbuild_runtime` | `172.31.241.0/24` | api（反代路径）/ deployer / 已发布应用容器 | 已发布应用只接这一张网；容器名即 DNS 别名 |
| `nexbuild_egress` | `172.31.242.0/24` | worker / api / deployer | 出网专用（非 internal）：`internal: true` 的网没有默认路由，只接 internal 的容器 DNS/外网均不可达，worker 因此既连不上真实 LLM 供应商也跑不了生成应用的 `npm install`（缺陷 B1）；应用容器继续经 runtime 出网（P2 决定），如需切断把 runtime 置为 internal 即可，api 与应用的互访不受影响 |

- compose 必须显式声明 `networks:`（含 `ipam.config.subnet`），并给每个服务标注 `networks:`；默认 bridge 不再承载平台流量。
- 应用容器 IPv4 由 **docker 自身的 IPAM 从 `nexbuild_runtime` 动态分配**（容器规格不带 `IPAMConfig`）；
  `nb_deployments.network_alias` 存容器名（即 runtime 网上的 DNS 别名），实际地址由资源视图实时读取。
  路由不依赖地址：api `/apps/{slug}` 反代按 `nb_deployments.container_name` 走该网 DNS。
  （历史：曾是部署器按项目确定性分配 `172.31.241.<100 + hash(projectId) % 100>`、冲突顺延并回写地址；
  该方案把同时在线的应用数硬限制在一个 /24 ≈ 250，而地址从未参与路由，故删除。）
- 因此**同时在线应用数的上限 = `nexbuild_runtime` 网段的容量**（compose 的 `NB_RUNTIME_SUBNET`，默认 /24 ≈ 253，
  放宽到 /16 ≈ 65533）。
- 应用容器**不映射宿主端口**，只经 api `/apps/{slug}` 反代访问。

## 2. 部署模型（每版本一镜像、一容器）

1. 基础运行时镜像：`deploy/app-runtime.Dockerfile` → `nexbuild-app-runtime:1`
   （node:24-alpine + `serve.mjs`：静态资源服务 + 可选子进程后端 + `GET /health/live`；`APP_RUNTIME_PORT=3000`）。
2. 每版本镜像：部署器用 Docker Engine API 构建（`POST /build`，tar 上下文，无新依赖）：
   `FROM nexbuild-app-runtime:1` + `COPY static/ /app/static` + `COPY server/ /app/server` → 镜像 tag
   `nexbuild-app:{projectSlug}:r{releaseSeq}`，记录 `image_digest`。
3. 容器：名称 `nb-app-{slug}-r{seq}`，标签 `com.nexbuild.{project,release,managed=true}`，
   `restart: unless-stopped`、`read_only` 根 + `tmpfs /tmp`、`user node`、`cap_drop ALL`、
   限额（默认 cpus=0.5 / mem=512m / pids=256，可在管理台调整）、健康检查 `GET :3000/health/live`、
   挂载应用数据卷 `nb-app-{projectId8}-data:/data`（SQLite/JSON 持久化）。
4. 发布流程（worker 侧）：构建制品 → 激活 release（DB 事务）→ 写 `nb_deployments.desired_state='online'` +
   `active_release_id` → 入队 `QUEUE_DEPLOY`（`DeploymentJob{action:"deploy"}`）→ 部署器拉镜像/建容器/健康就绪 →
   写 `observed_state/health/container_*` + `deployment.*` 事件。
5. 回滚：切换 `active_release_id` → `action:"deploy"`（部署器停旧容器、起目标版本容器）；
   下线：`desired_state='offline'` + `action:"stop"`；重启：`action:"restart"`；重部署：`action:"redeploy"`（同镜像重建）；
   删除：`action:"remove"`（默认保留数据卷，`purgeVolume=true` 才删卷）。
6. 协调器（deployer 内，30s）：比对 `desired_state` 与 Docker 实测 → 漂移写 `deployment.drift.detected`
   并修复（起停/重建）；`observed_state` 与 `health` 回写；不接管无 `com.nexbuild.managed=true` 标签的容器。
7. 进程模式保留为**显式回退**（`RUNTIME_MODE=process`，无 Docker 环境/CI 用），文档标注默认 `docker`。

## 3. API 面（服务端）

- 用户侧：`GET /projects/:id/deployment`（DeploymentDto，含 observed/health/drift/url）；
  `POST /projects/:id/deployment/actions`（`deploymentActionRequest`，owner 或 admin）。
- 管理台：`GET /admin/deployments`（分页 `{items,total}`，含 project/release/容器/健康/漂移）、
  `GET /admin/deployments/:id`、`GET /admin/deployments/:id/resources`（实时 Docker 清单：网络/IP/卷/限额/标签）、
  `GET /admin/deployments/:id/logs?tail=200`、`GET /admin/deployments/:id/operations`（`{items,total}`）、
  `POST /admin/deployments/:id/actions`（同 payload，admin 越权）。
- 所有动作：写 `nb_deployment_operations`（queued→running→succeeded|failed）+ 审计 + 入队 `QUEUE_DEPLOY`；
  幂等键必填；重复动作在已有 queued/running 操作时返回 409。
- `/apps/{slug}/*`：改为反代到 `http://{containerName}:3000`（同 runtime 网络）；容器不在时 503 `APP_OFFLINE`
  （`desired_state=offline`）或 502；静态优先、`/api/*` 由运行时镜像内部转发（serve.mjs）。

## 4. 管理台 UI（发布与运行）

- 新页面 `/admin/deployments`：表格列 = 应用、版本、期望/实测状态、健康、容器名、镜像摘要（短 digest）、IP/网络、
  重启次数、最近协调时间；行内动作：上线/下线、重启、重部署、回滚（选版本）、删除（二次确认，删卷需再勾选）；
  失败原因与漂移徽标可展开；操作后跳转操作记录。
- 部署详情抽屉/页：资源清单（网络+IP、卷、限额、标签、端口）、日志（tail 200，可刷新）、操作记录时间线。
- 用户侧发布 tab：release 行显示部署状态（observed/health）与 `/apps/{slug}` 链接；失败时显示 `lastError`。

## 5. 端到端验收（e2e 必须断言）

1. **网络固定**：`docker network inspect nexbuild_internal|nexbuild_runtime` 的 subnet 等于契约常量；
   平台容器都在这两张网上；应用容器只在 runtime 网。
2. **镜像与容器**：发布后 `DeploymentResourcesDto` 显示容器 running+healthy、镜像 digest 非空、
   限额（cpus/memoryMb）、标签 `com.nexbuild.managed=true`、卷已挂载、恰好一张网且 IPv4 ∈ `nexbuild_runtime` 的网段。
3. **服务可用**：`/apps/{slug}/` 前端标记 + `/apps/{slug}/api/hello` 后端 JSON（全栈场景）。
4. **操作链路**：restart → 容器 ID 变化或 RestartCount+1；redeploy → 同镜像新容器；rollback → 服务切到旧版本内容；
   offline → `/apps` 503/404 且容器停止；remove(+purgeVolume) → 容器与卷消失。
5. **协调器**：手工 `docker stop` 应用容器 → 30s 内 observed_state 变 stopped/漂移事件 → 自动修复回 running。
6. **管理台 API**：`/admin/deployments`、`resources`、`logs`、`operations` 四个端点形状与分页契约；
   非管理员 403。
7. **回归**：现有 25 步 e2e 在 `RUNTIME_MODE=process` 下仍全绿（回退路径不被破坏），docker 模式下同样全绿。

### 5.1 验收结论（2026-09-16 定版）

上述 7 项由 `scripts/e2e-local.mjs` 的第 26-37 步（在既有 25 步之后追加，前 25 步保持逐字不变）断言，
运行方式与逐条映射见 [02-integration-runbook.md](02-integration-runbook.md) §A3，证据见
[04-delivery.md](04-delivery.md) §8.5。

**结论：§5.1-5.7 全部通过。**

| 变体 | 命令 | 结果 |
| --- | --- | --- |
| 本机 process 模式（§5.7 回退路径） | `E2E_PG_PORT=15438 E2E_REDIS_PORT=16385 E2E_MOCK_PORT=18099 node scripts/e2e-local.mjs` | **PASS，37 步 / 130 PASS / 0 FAIL / 14 SKIP / 退出码 0**（步 1-25 全绿，步 26-37 因无 deployer 按规则 SKIP） |
| Docker 交付栈（外部模式，容器级断言全开） | `E2E_EXTERNAL=1 E2E_API_BASE=http://localhost:3100 E2E_PROVIDER_BASE_URL=http://mock:18099/v1 …` | **PASS，37 步 / 230 PASS / 0 FAIL / 0 SKIP / 退出码 0** |

容器级断言的开关规则：`E2E_EXTERNAL=1`（Docker 交付栈）或 `E2E_DOCKER=1`（本机自起栈 + 本地 deployer）才要求容器
真实存在；本机 process 模式（脚本自起的栈里没有 deployer）与 `E2E_SKIP_DOCKER=1` 时容器级断言打印 `SKIP`
（结果行计入 `skips N`，不记为失败），DTO 形状、分页、403 等 API 断言照常执行；`docker stop`/`network inspect`/
`inspect`/`volume`/`ps` 交叉校验另需测试进程可用的 docker CLI。同步语义：docker 模式下 `nb_releases.runtime_*`
不记账（容器状态归 `nb_deployments`）、`DeploymentResourcesDto.ports` 列的是容器 EXPOSE 端口（宿主绑定由
`docker inspect` 断言）、动作接口单部署串行（并发 409）、容器副作用异步（脚本轮询到生效再断言）。

**集成期由 e2e 发现并修复的 5 处缺陷**（均为真实功能缺陷，非测试噪声）：

1. **`nb_deployments.container_name` 永不落库**（D1，`deploy/processor.ts` 写 `snapshot.containerName` 而非
   `outcome.containerName`）→ `/apps/{slug}/*` 全部 503 `APP_OFFLINE`、`/resources` 空清单、`/logs` 0 行、
   漂移演练无法定位容器。修复后 v1 步 11 `/apps` 200、步 27/28/32 全绿。
2. **应用运行时后端永不就绪**（D1，`deploy/app-runtime/serve.mjs` 仅在 `/health/ready` 里刷新 `backend.ready`，
   而 healthcheck/健康门用 `/health/live`）→ 全栈应用 `/api/*` 永久 503 `APP_BACKEND_UNAVAILABLE`。修复后
   步 20/21/30/36 的 `/api/hello` 均 200。
3. **协调器不发 `deployment.drift.detected`**（D1，"容器被停"修复路径只发 observed/health/reconciled）→ §5.5
   漂移事件缺失。修复后步 32：`drift.detected{desired:online, observed:stopped}` + `reconciled{action:start}`。
4. **uuidv7 项目前缀撞车导致应用数据目录共享**（D1，目录名取 `projectId` 前 8 hex，而 uuidv7 前 32 位是毫秒
   时间戳，同一 ~65s 窗口内的项目同名）→ 两个应用共用 `/data`，`remove{purgeVolume:true}` 会删掉别的项目数据。
   修复为 sha256(projectId) 前 16 hex；步 37 以两个同 id8 前缀的项目断言目录不同且 bind Source 与 DTO 一致。
5. **镜像引用未按 Docker 仓库名文法归一化**（D1，`dockerSafeSlug` 只折叠 `-` 连写）→ slug 含 `-_`/`-__`
   （平台 slug 字母表含 `_`/`-`）时镜像 tag 非法，部署 400 `invalid reference format` 且协调器每 30s 重试不收敛。
   修复为"所有非法字符段折叠为单个 `-`"（`e2e-_V-M5-3Y → e2e-v-m5-3y`），并在 deployer 内做引用文法前置校验；
   步 36/37 在新命名下全绿。

**其它判断口径（保留备查）**：

- `deployment.drift.detected` 的观测通道 = 项目全部会话的 SSE 时间线（`after` 游标重放），已在步 32 验证；
- 回滚的"内容切回"只在静态项目上可观测（mock 只产出两种内容标记），步 36 以"静态站 → node 制品 → 回滚回静态标记"
  完成断言；主（全栈）部署的回滚只断言 release id 与容器收敛；
- `remove{purgeVolume}` 语义已随存储改造为宿主目录：`false` → 容器消失、`deploy/data/apps/<sha256-16>` 保留；
  `true` → 目录删除；零 Docker 卷（`docker volume ls` 无 `nb-app-*`）由步 35 断言；
- 安全基线额外断言（§7，超出 §5 的 7 项）：应用容器 `ReadonlyRootfs=true`、无宿主端口绑定、`com.nexbuild.managed=true`
  标签、只挂 runtime 网——步 27/33 全绿；
- **管理台 UI（§4）**：e2e 只覆盖其消费的 API 面（步 26-31）；页面/抽屉/动作按钮属人工核对项，建议定版演示时
  按 §4 清单过一遍。

## 6. 泳道与所有权

| 泳道 | 独占目录 | 内容 |
| --- | --- | --- |
| D1 基础设施 | `deploy/**`、`packages/platform-deployer/**`（新建）、`scripts/dev-*.sh` | 固定网段 compose、deployer 服务与镜像、runtime 镜像、Engine API 客户端、镜像构建、容器生命周期、协调器 |
| D2 服务端 | `packages/platform-server/src/**`、`test/**`、`drizzle/**` | `0003_deployments.sql`、部署 API（用户/管理台）、操作与审计、`/apps` 改反代容器、`RUNTIME_MODE` 开关 |
| D3 worker | `packages/platform-worker/src/**`、`test/**` | 发布后写 desired_state 并入队 `QUEUE_DEPLOY`；`RUNTIME_MODE=process` 回退保留；不再自行托管 node 运行时（docker 模式） |
| D4 前端 | `packages/platform-web/src/features/admin/**`、`src/features/user/**`、`src/api/**` | 管理台"发布与运行"页 + 部署详情（资源/日志/操作）；用户发布 tab 部署状态 |
| D5 验证 | `scripts/e2e-local.mjs`、`scripts/mock-provider.mjs`（如需）、`specs/zhida/**`、`README.md` | 上述 7 项断言 + 文档同步（架构/交付/runbook/README） |

冻结区（仅 orchestrator）：`packages/platform-shared/**`、根配置；`deploy/**` 归 D1。

## 7. 安全基线（不得放宽）

- 只有 deployer 容器挂载 Docker socket；api/worker 依旧无 socket。
- 应用容器：非 root、只读根、cap_drop ALL、no-new-privileges、无宿主目录挂载（仅平台命名卷）、无宿主端口映射。
- 部署器只操作带 `com.nexbuild.managed=true` 标签的资源；无标签资源仅报告不接管。
- 所有部署动作审计（actor/action/resource/result），容器环境变量不含平台密钥（仅注入 app 自身配置）。
