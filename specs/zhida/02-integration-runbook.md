# NexBuild 集成验证 Runbook（orchestrator 用）

前置：5 个 lane 已交付；`npm run build`（pi 链）成功；platform-shared/server/worker 可 build。
本机命令统一：`export PATH=~/.nvm/versions/node/v24.15.0/bin:$PATH`

> Docker 注意（WS1 实测）：本机 Docker Desktop 走 registry mirror（docker.m.daocloud.io / docker.imgdb.de），
> 偶发损坏 manifest → BuildKit "failed size validation"。构建镜像失败时先
> `docker pull node:24-bookworm node:24-bookworm-slim node:24-alpine nginx:1.29-alpine postgres:16-alpine redis:7-alpine`
> 再重试 build。compose 的 build context 是仓库根（`context: ..`），Dockerfile 用 `npm run build:offline`。

## A. 本机全流程（最快调试路径）

**自动化版**：`node scripts/e2e-local.mjs`（前置：infra 容器在 5433/6380 运行、`nexbuild_e2e` 库已建、
全部包已 build；自动起 mock/api/worker 并断言 **42 步**）：
前 16 步为 v1 回归基线（登录→模型配置→生成 SSE→落盘→二轮续接→模型切换生效→SSE 游标重放→预览→发布→
/apps→回滚/下线→管理台 API→注册开关生效→用户隔离→取消），中间 9 步为 v2 功能补全（模板→全栈生成→全栈预览→
node 制品发布与运行时→重启 runtime→可见性/市场→源码导出→会话复制→运行时离线，逐条对应
[10-features-v2.md](10-features-v2.md) §3 的 6 项验收），其后 12 步为 v3 部署管理（见 §A3，逐条对应
[20-deployment.md](20-deployment.md) §5 的 7 项验收），最后 5 步为 v3.5 缺陷修复轮（见 §A4，逐条对应
[30-defect-backlog.md](30-defect-backlog.md) 验收节）。
`E2E_VERBOSE=1` 看服务日志，`E2E_KEEP=1` 保留工作区，`E2E_EXTERNAL=1` 打已运行的栈（见下方 Docker 外部模式），
`E2E_SKIP_DOCKER=1` 跳过容器级断言（无 Docker 环境），`E2E_DOCKER=1` 在本机自起栈上强制容器级断言。
脚本使用独立 redis DB（`E2E_REDIS_DB`，默认 /9）与独立 postgres 库（`E2E_DB`，默认 `nexbuild_e2e`）避免与其他环境串队列。
端口可用 env 覆盖：`E2E_PG_PORT`(5433)、`E2E_REDIS_PORT`(6380)、`E2E_MOCK_PORT`(18099)、`E2E_API_BASE`(http://127.0.0.1:18090)。
本机首次运行需先建库（api 不会自动建库）：

```
PGPASSWORD=nexbuild psql -h 127.0.0.1 -p 5433 -U nexbuild -d postgres -c 'CREATE DATABASE nexbuild_e2e'
```

用自备容器（不动 compose 栈）时的等价命令：

```
docker run -d --name nb-l5-pg -p 127.0.0.1:15435:5432 -e POSTGRES_USER=nexbuild -e POSTGRES_PASSWORD=nexbuild -e POSTGRES_DB=nexbuild_e2e postgres:16-alpine
docker run -d --name nb-l5-redis -p 127.0.0.1:16382:6379 redis:7-alpine
E2E_PG_PORT=15435 E2E_REDIS_PORT=16382 E2E_MOCK_PORT=18099 node scripts/e2e-local.mjs
```

**Docker 栈验收（外部模式）**：
```
cd deploy && docker compose --env-file .env -f docker-compose.yml up -d --build
docker compose --env-file .env -f docker-compose.yml --profile mock up -d
E2E_EXTERNAL=1 E2E_API_BASE=http://localhost:3100 E2E_PROVIDER_BASE_URL=http://mock:18099/v1 \
  E2E_ADMIN_USER=$BOOTSTRAP_ADMIN_USERNAME E2E_ADMIN_PASS=$BOOTSTRAP_ADMIN_PASSWORD \
  node scripts/e2e-local.mjs
```
手动步骤如下：

1. 基础设施：`docker compose -f deploy/docker-compose.infra.yml up -d`（pg 127.0.0.1:5433，redis 127.0.0.1:6379；若无该文件用 docker run 等价起）。
2. Mock 模型：`node scripts/mock-provider.mjs 18099 &`
3. 构建：`npm run build --workspace @nexbuild/platform-shared --workspace @nexbuild/platform-server --workspace @nexbuild/platform-worker`
4. 起 api：
   ```
   PORT=8080 DATABASE_URL=postgres://nexbuild:nexbuild@127.0.0.1:5433/nexbuild \
   REDIS_URL=redis://127.0.0.1:6379 JWT_SECRET=$(openssl rand -hex 32) \
   WORKSPACES_DIR=/tmp/nb-workspaces RELEASES_DIR=/tmp/nb-releases \
   BOOTSTRAP_ADMIN_USERNAME=admin BOOTSTRAP_ADMIN_PASSWORD=Admin12345678 \
   PUBLIC_BASE_URL=http://localhost:5173 node packages/platform-server/dist/index.js &
   ```
   （注意：JWT_SECRET 必须与 worker 一致——先 export 到一个变量再两处引用。）
5. 起 worker：同 env（无 PORT）+ `PI_CLI_PATH=$PWD/packages/coding-agent/dist/bundle/cli.js node packages/platform-worker/dist/index.js &`
6. 起 web：`npm run dev --workspace @nexbuild/platform-web`（:5173，代理 /api → 8080）。
7. curl 验证链（每步断言）：
   - `GET /api/v1/public/config` → registrationEnabled
   - `POST /api/v1/auth/login {admin/Admin12345678}` → token
   - `POST /api/v1/admin/providers {name:"mock",api:"openai-completions",baseUrl:"http://127.0.0.1:18099/v1",apiKey:"mock"}` → id；`:test` → ok
   - `POST /api/v1/admin/models {providerId,modelId:"mock-model",displayName:"Mock",isDefault:true}` → id；`GET /api/v1/models` 含它
   - `POST /api/v1/projects {prompt:"帮我做一个个人主页"}` → projectId+conversationId；队列被 worker 消费
   - `curl -N /api/v1/conversations/{cid}/events?after=0 -H "Authorization: Bearer …"` → 依次看到 turn.started、agent.message.delta、agent.tool.started(write)、agent.file.changed(index.html)、agent.tool.completed、（第二轮 write README.md）、turn.completed
   - 磁盘断言：/tmp/nb-workspaces/{sha256(projectId)[:24]}/index.html 存在且含 "NexBuild Mock App"
   - `POST /api/v1/projects/{pid}/preview` → 轮询 `GET /previews/{id}` 到 ready → `curl http://127.0.0.1:8080/preview/{id}/` 返回 index.html 内容
   - `POST /api/v1/projects/{pid}/releases {}` → 轮询 `GET /releases/{id}` 到 active → `curl http://127.0.0.1:8080/apps/{slug}/` 返回构建后页面（base=/apps/{slug}/ 资源路径正确）
   - `POST /api/v1/releases/{id}/rollback`（先发第二个 release 再回滚）→ active 切换
   - 浏览器人工路径：:5173 登录 → 首页创建 → 工作台时间线流式 → 预览 iframe → 发布 tab → /admin 各页。
   - v2 功能链（对应 §3 验收 1-5，逐步断言）：
     - 模板：`GET /api/v1/templates` 非空（TemplateOptionDto：id/key/name，无 prompt 字段）；`POST /api/v1/projects {prompt,templateKey}` → 项目与 `GET /projects/{pid}` 均回显 `templateKey`
     - 全栈生成：`POST /api/v1/projects {prompt:"…全栈…/…接口…"}` → `GET /projects/{pid}/files` 列出 `frontend/index.html`、`backend/server.js`、`backend/package.json`、`README.md`；`files?path=frontend/index.html` 含 `NexBuild Mock Fullstack`；`files?path=backend/server.js` 含 `/health/live`
     - 全栈预览：`POST /projects/{pid}/preview` → `GET /previews/{id}` 到 ready → `curl /preview/{id}/` 返回前端标记；`curl /preview/{id}/api/hello` 返回后端 JSON（`{"message":"hello from NexBuild backend",…}`）
     - 全栈发布与运行时：`POST /projects/{pid}/releases {}` → `GET /releases/{id}` 到 `state=active`、`artifactKind=node`、`runtimeState=running`（`runtimePort` 落在 4300-4399）；会话时间线出现 `release.runtime.started`；`curl /apps/{slug}/` 与 `curl /apps/{slug}/api/hello` 均 200
     - 重启：`POST /releases/{id}/restart-runtime` → 轮询 `/apps/{slug}/` 与 `/apps/{slug}/api/hello` 恢复 200，`runtimeState` 回到 running
     - 离线：`POST /releases/{id}/offline` → `/apps/{slug}/` 与 `/apps/{slug}/api/hello` 均 404、`runtimeState=stopped`（本机模式下另断言 runtime 端口不再监听）
     - 可见性/市场：`PATCH /projects/{pid}/visibility {visibility:"public"}` → `GET /projects/{pid}` `visibility=public` → `GET /api/v1/gallery` 含该应用（GalleryAppDto.url=/apps/{slug}/）；`PUT /admin/settings {gallery_enabled:false}` + 6s → `GET /gallery` 为空 → 复原 `true` 后再现
     - 导出：`GET /projects/{pid}/export` → ExportDto.downloadUrl（`/api/v1/projects/{id}/export/download?token=…`）→ 直接下载得到 store-only ZIP（前 2 字节 `PK`、>200 字节、含 `index.html` 条目；全栈项目另含 `frontend/index.html`/`backend/server.js`）
     - 会话：`GET /projects/{pid}/conversations` ≥1 → `POST /api/v1/conversations/{cid}/copy {title?}` → 列表出现新会话且 `sourceConversationId` 指向源会话 → 新会话 `GET /conversations/{new}/events?after=0` 可重放出 `conversation.copied`，事件序列独立且严格递增
8. 管理台生效验证：改模板 scaffoldPrompt（admin API）→ 新项目首轮 prompt 变化；关 registration_enabled → 注册 403；改 generation_concurrency → worker 日志并发变化；禁用用户 → 其 token 下一请求 401/403。

### A2. 全栈场景（v2，F1/F2/F7）单独跑

全栈场景由 mock provider 按提示词触发：`scripts/mock-provider.mjs` 检查最后一条 user 消息是否含 `全栈|后端|接口|API`，
命中则一轮写 4 个文件（`frontend/index.html`、`backend/server.js`、`backend/package.json`、`README.md`），
否则走 v1 的静态站路径（`index.html` → 第二轮 `README.md`）。因此同一个脚本可同时覆盖两类制品，无需额外场景文件。

- 只跑全栈段（跳过 v1 回归）不现实：新断言依赖已有项目（导出用静态项目、可见性用全栈项目的 active release）。
  最小验证仍是整脚本；若只想快速看全栈链路，用 `E2E_VERBOSE=1 E2E_KEEP=1` 运行并观察第 17-25 步（`== [17] …` 起的日志）。
- 后端约定（L1/L2/L5 共用）：工作目录 `backend/`、`PORT` 环境变量、`GET /health/live` 2xx；预览代理
  `/preview/{id}/api/*` 去前缀转 `api_port`，其余走 `web_port`；发布清单 `kind:"node"`，
  运行时端口取 `RELEASE_PORT_MIN..MAX`(4300-4399)，`/apps/{slug}/api/*` 反代 `runtime_port`。
- Docker 外部模式的等价命令（mock 容器在 compose 网络内，worker 用 `http://mock:18099/v1` 访问）：

```
E2E_EXTERNAL=1 E2E_API_BASE=http://localhost:3100 E2E_PROVIDER_BASE_URL=http://mock:18099/v1 \
  E2E_ADMIN_USER=$BOOTSTRAP_ADMIN_USERNAME E2E_ADMIN_PASS=$BOOTSTRAP_ADMIN_PASSWORD \
  node scripts/e2e-local.mjs
```

  外部模式下 `runtimePort` 在容器内网不可探测，脚本跳过“端口不再监听”一条，其余断言一致；
  `E2E_KEEP=1` 时保留工作区/发布目录以便人工检查 `frontend/`、`backend/`、`static/`、`server/` 布局与 `manifest.json`。

### A3. v3 部署管理链（Docker 部署，步 26-36）

v3 段落跟在 v2 链之后自动执行，逐条对应 [20-deployment.md](20-deployment.md) §5：

| 步 | 断言 | 依赖泳道 |
| --- | --- | --- |
| 26 | 全栈项目重新发布后 `GET /projects/{id}/deployment`：DeploymentDto 全字段 + 冻结枚举；`observedState=running`、`health=healthy`、`containerName`/`imageDigest` 非空、`drift=false`、`activeReleaseId` 指向本次发布 | D2 API + D1 deployer |
| 27 | `GET /admin/deployments/{id}/resources`：容器 running+healthy、镜像摘要非空、标签 `com.nexbuild.managed=true`、`cpus/memoryMb` 非空、卷挂到 `/data`、恰好一张网且 IPv4 ∈ `nexbuild_runtime` 的网段、无宿主端口映射 | D1 容器规格 |
| 28 | `GET /admin/deployments/{id}/logs?tail=100`：`lines` 非空且 ≤100 行、`truncated` 为布尔、带 `containerName` | D1/D2 |
| 29 | `POST /admin/deployments/{id}/actions {restart}` → 容器 ID 变化或 RestartCount+1，`/apps/{slug}/` 仍 200 | D2/D1 |
| 30 | `{action:"redeploy"}` → 同镜像新容器 ID，`/apps/{slug}/` 与 `/api/hello` 仍 200 | D2/D1 |
| 31 | `GET /admin/deployments` 与 `/operations` 的 `{items,total}`、limit/offset 边界（limit=1、offset=total）；非管理员在全部 admin 部署端点（含 actions）403，非 owner 打用户侧 actions 403/404 | D2 |
| 32 | 协调器漂移：`docker stop {containerName}` → observed/health 退化 + 时间线出现 `deployment.drift.detected` → 150s 内自愈回 running/healthy | D1 协调器 + D1/D2 事件 |
| 33 | 网络固定：`nexbuild_internal` subnet `172.31.240.0/24`、`nexbuild_runtime` subnet `172.31.241.0/24`；应用容器只挂 runtime 网、只读根、无宿主端口绑定 | D1 compose |
| 34 | `{action:"stop"}` → `desiredState=offline` + `observedState=stopped` + `/apps/{slug}/` 503/404 | D2/D3 |
| 35 | `{action:"remove",purgeVolume:false}` → 容器消失、数据卷仍在；随后 `{action:"remove",purgeVolume:true}` → 卷一并删除（容器保持消失） | D1/D2 |
| 36 | 回滚：静态项目先发 r1（静态站），加一轮“全栈”提示词后再发 r2（node 制品，`artifactKind=node`），回滚到 r1（admin action `deploy{releaseId:r1}`，404/409 时回退 `POST /releases/{r1}/rollback`）→ `/apps/{slug}/` 内容切回 r1 静态标记、后端 JSON 不再服务 | D2/D1 |
| 37 | 数据隔离：连发两个项目（同一 uuidv7 时间窗）并各自发布 → 两个部署的 `volumeName` 是**不同**的绝对宿主目录；`docker inspect` 的 `/data` bind Source 各自匹配自己的 DTO 目录且 A≠B（只读断言；删卷隔离由 D1 单测覆盖） | D1 存储命名 |

**运行模式与容器级断言**（同一脚本，判定如下）：

| 变体 | 命令要点 | 容器级断言 |
| --- | --- | --- |
| 本机 process 模式（`RUNTIME_MODE=process`，默认回退路径） | `E2E_PG_PORT=15438 E2E_REDIS_PORT=16385 node scripts/e2e-local.mjs` | 自动关闭：脚本自起的栈只有 mock/api/worker，没有 deployer；仍校验 DTO 形状、分页、403 |
| 无 Docker 环境 | 追加 `E2E_SKIP_DOCKER=1` | 关闭（并在结果行计入 `skips N`） |
| Docker 交付栈（外部模式） | `E2E_EXTERNAL=1 E2E_API_BASE=http://localhost:3100 …`（见 §A/§B） | 全部开启 |
| 本机自起栈 + 本地 deployer | 追加 `E2E_DOCKER=1` | 强制开启 |

规则：只有 `E2E_EXTERNAL=1` 或 `E2E_DOCKER=1` 才要求容器真实存在；否则容器级断言打印 `SKIP`（不记为失败）。
涉及 `docker stop`/`docker network inspect`/`docker volume inspect`/`docker ps` 的交叉校验另需测试进程内可用的
docker CLI（`docker version` 成功），不可用时单独 `SKIP`。漂移步（32）会真的停掉一个应用容器，需平台与测试进程
共用同一个 Docker engine；外部模式下改完由协调器自愈，无需人工介入。

### A4. v3.5 缺陷修复轮（步 38-42）

逐条对应 [30-defect-backlog.md](30-defect-backlog.md) 验收节；同样走非抛出 `req()`，缺路由=一条精确 FAIL：

| 步 | 断言 | 对应缺陷 |
| --- | --- | --- |
| 38 | 新建并发布一个应用（默认 private）：匿名 `GET /apps/{slug}/` → **401**；owner `GET /projects/:id/app-access` → `{url,expiresAt}`（expiresAt 可解析）；匿名访问令牌 URL → 200 + `Set-Cookie nb_app_access`；仅带该 Cookie 访问 `/apps/{slug}/` → 200；`PATCH visibility=public` → 匿名 200；**恢复 private** → 匿名 401 | B2 |
| 39 | `GET /previews` 列出本次运行的预览（含 `projectName` 与非空 `state`，命中 `openedPreviews` 中的 id；列表为空时先自建一个预览）→ 经列表路径 `POST /previews/:id/stop` → 轮询到该预览不再处于 ready（消失或 stopped/failed） | B4 |
| 40 | 会话 `POST /conversations/:id/archive` → `GET /projects/:id/conversations?includeArchived=1` 出现该会话且带 `archivedAt` → 默认列表隐藏 → `POST /conversations/:id/unarchive` → 默认列表恢复且 `archivedAt` 清空 | B5 |
| 41 | `GET /admin/deployments?q=<slug 片段>` 与 `/admin/releases?q=…`：返回行数 ≥1，且**每一行**的 projectName/projectSlug 都命中该片段；负例 `q=zzz-no-such-project-zzz` 返回空页 | B6 |
| 42 | 出网（条件性）：`E2E_SKIP_EGRESS=1`、本机自起变体（无 worker 容器）、docker CLI 不可用、或宿主离线时 **SKIP**（带原因）；否则 `docker exec ${E2E_EGRESS_CONTAINER:-nexbuild-worker-1} node -e "fetch('https://registry.npmjs.org/-/ping')"` 期望 HTTP 200 | B1 |

驱动的等价命令（外部模式，mock 容器在 compose 网络内，worker 用 `http://mock:18099/v1` 访问）：

```
E2E_EXTERNAL=1 E2E_API_BASE=http://localhost:3100 E2E_PROVIDER_BASE_URL=http://mock:18099/v1 \
  E2E_ADMIN_USER=$BOOTSTRAP_ADMIN_USERNAME E2E_ADMIN_PASS=$BOOTSTRAP_ADMIN_PASSWORD \
  node scripts/e2e-local.mjs
```

- 手工最小复现（api+worker 已起、mock 已配）：

```
TOKEN=$(curl -s localhost:8080/api/v1/auth/login -H 'content-type: application/json' \
  -d '{"username":"admin","password":"Admin12345678"}' | jq -r .accessToken)
PID=$(curl -s localhost:8080/api/v1/projects -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"prompt":"帮我做一个全栈应用，前端调用后端接口 /api/hello"}' | jq -r .id)
curl -s localhost:8080/api/v1/projects/$PID/files -H "authorization: Bearer $TOKEN" | jq -r '.[].path'
curl -s -X POST localhost:8080/api/v1/projects/$PID/preview -H "authorization: Bearer $TOKEN" -H "idempotency-key: $(uuidgen)"
# → GET /previews/{id} 到 ready，然后：curl localhost:8080/preview/{id}/api/hello
```

### A5. v4 全栈骨架重步骤（步 43）

- 触发：默认执行于两个变体；`E2E_SKIP_HEAVY=1` 跳过（CI 快速通道）。
- 内容：`templateKey=react-fullstack` 创建 → 断言骨架关键文件在文件 API 可见 → 预览（真实 npm install
  react+antd+express，预算 12min）→ `/preview/{id}/` 为 vite dev 页（含 `/@vite/` 或 `/src/main.tsx`）→
  `/preview/{id}/api/tasks` GET 200 JSON + POST 建任务 + GET 含新任务（node:sqlite 写读）→ 发布（vite build + tsc，
  预算 8min）→ release active + `artifactKind=node` → 部署 running/healthy（docker 变体）→ `/apps/{slug}/` 为构建版
  React 页（assets/ 引用、无 vite dev 标记）→ `/apps/{slug}/api/tasks` CRUD → 数据落在
  `deploy/data/apps/{sha256(projectId)[:16]}/app.db`（经 `GET /projects/{id}/data/files|sqlite|sqlite/rows` 断言，
  两变体通用）。
- 轻量步骤（1-16、37 等）显式 `templateKey:"web-app"`，与平台默认模板解耦（默认已翻转为 react-fullstack）。
- 首跑慢属预期（antd 安装）；worker npm 缓存 `deploy/data/npm-cache` 持久化后二次跑显著加速。

## B. Docker 全流程（交付验收）

1. `cd deploy && cp .env.example .env`，填 JWT_SECRET（openssl rand -hex 32）、BOOTSTRAP_ADMIN_PASSWORD。
2. `docker compose --env-file .env -f docker-compose.yml up -d --build`（首建较慢；v3 起 compose 显式声明
   `nexbuild_internal`(172.31.240.0/24, internal) 与 `nexbuild_runtime`(172.31.241.0/24)，并多一个 `deployer`
   服务——唯一挂载 docker socket 的容器）。
3. 应用基础运行时镜像：`deploy/app-runtime.Dockerfile` → `nexbuild-app-runtime:1`（node:24-alpine + `serve.mjs`：
   静态资源 + 可选子进程后端 + `GET /health/live`；`APP_RUNTIME_PORT=3000`）。compose/deployer 会构建或直接
   `docker build -f deploy/app-runtime.Dockerfile -t nexbuild-app-runtime:1 .`；每个发布版本再由 deployer 用
   Engine API（`POST /build`，tar 上下文）在其之上构建 `nexbuild-app/{slug}:r{seq}`（冒号形式
   `nexbuild-app:{slug}:r{seq}` 不是合法 Docker reference，任务书 §2.2 的写法以实际实现为准）。基础镜像缺失时发布会在
   部署阶段失败（构建日志与 `nb_deployment_operations.error` 可见）。
4. `docker compose --env-file .env -f docker-compose.yml --profile mock up -d mock`（e2e 时）。
5. 健康：`docker compose ps` 全部 healthy/Up；`curl http://localhost:3100/api/v1/health/live`。
6. 网络与服务归属自检：
   ```
   docker network inspect nexbuild_internal --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}'   # 172.31.240.0/24
   docker network inspect nexbuild_runtime  --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}'   # 172.31.241.0/24
   docker ps --format '{{.Names}}' | sort   # api/worker/deployer/web/postgres/redis + nb-app-{slug}-r{seq}
   docker inspect nb-app-{slug}-r{seq} --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}'  # 只有 runtime 网
   ```
7. 浏览器 http://localhost:3100：admin 登录 → 管理台配置 mock provider（baseUrl `http://mock:18099/v1`，key `mock`，model `mock-model`，set-default）→ 回工作台创建项目（提示词含"全栈"可触发全栈模板）→ 时间线出事件 → 预览（`/preview/{id}/` 与 `/preview/{id}/api/hello`）→ 发布（发布 Tab 显示 runtimeState/重启按钮）→ `http://localhost:3100/apps/{slug}/` 与 `/apps/{slug}/api/hello` 均可访问 → 模板中心 `/templates`、应用市场 `/gallery`、源码导出按钮、会话历史/复制。
8. 管理台"发布与运行"页 `/admin/deployments`：应用/版本/期望与实测状态/健康/容器名/镜像摘要/IP+网络/重启次数/最近协调
   时间；行内上线、下线、重启、重部署、回滚（选版本）、删除（删卷需二次勾选）；展开看失败原因与漂移徽标；详情抽屉看
   资源清单（网络+IP、卷、限额、标签、端口）、日志（tail 200）与操作记录时间线。
9. 故障演练：`docker compose restart worker` 于生成中 → turn 恢复或干净失败（孤儿扫描）；断 SSE 重连（Last-Event-ID 补齐）；
   `docker stop nb-app-{slug}-r{seq}` → 30s 协调周期内出现漂移并自动修复（管理台漂移徽标 + `deployment.drift.detected` 事件）。
10. `docker compose down`（保留卷）/ `down -v`（全清；应用数据卷 `nb-app-{projectId8}-data` 需 `remove{purgeVolume:true}`
    或在管理台勾选删卷才会消失）。

## C. 回归门禁（合并后每次）

- `npx tsgo --noEmit`（根，0 错）
- `cd packages/platform-web && npx tsc --noEmit -p tsconfig.json`（0 错）
- `npx biome check packages/platform-server packages/platform-worker packages/platform-shared packages/platform-web/src`
- 各包 `npx vitest --run`
- `npm run build --workspace @nexbuild/platform-shared --workspace @nexbuild/platform-server --workspace @nexbuild/platform-worker && npm run build --workspace @nexbuild/platform-web`
- 端到端（定版验收，两种变体都要绿）：
  - 本机：`node scripts/e2e-local.mjs`（42 步 = v1 16 + v2 9 + v3 12 + v3.5 5；process 模式自动跳过容器级断言）
  - Docker 交付栈：`E2E_EXTERNAL=1 E2E_API_BASE=http://localhost:3100 E2E_PROVIDER_BASE_URL=http://mock:18099/v1
    E2E_ADMIN_USER=… E2E_ADMIN_PASS=… node scripts/e2e-local.mjs`（容器级断言全开）
  - 失败时用 `E2E_VERBOSE=1 E2E_KEEP=1` 复跑并读 api/worker 日志尾巴；结果行 `skips N` 列出被跳过（而非失败）的断言数
