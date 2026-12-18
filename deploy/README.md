# NexBuild 部署手册

从零到 `http://localhost:3100` 的完整步骤。目录所有权：D1（deploy lane，`deploy/**` + `packages/platform-deployer/**`）。

## 0. 架构速览

```
browser → web (nginx, 宿主 :3100 → 容器 :80)
            ├─ /          SPA 静态（platform-web dist）
            ├─ /api/*     → api:8080（Fastify，SSE 关 buffering）
            ├─ /preview/* → api:8080 → worker:4100-4199（默认端口段，管理台"容量与端口"可调大；vite/node dev，含 WS 升级）
            └─ /apps/*    → api:8080 → http://nb-app-{slug}-r{seq}:3000（runtime 网络内反代）
          api（platform-server）  worker（platform-worker，生成沙箱，init:true，非 root）
          deployer（platform-deployer，唯一挂 docker.sock 的服务）
          postgres:16-alpine  redis:7-alpine（均无宿主端口，仅容器网络内可达；本机调试 DB 时可临时恢复注释掉的调试口）
          permissions（busybox 一次性 init：建 deploy/data 各目录 + chown workspaces/releases/apps/npm-cache 给 uid 1000）
          app-runtime（一次性 service，构建 nexbuild-app-runtime:1 基础镜像后立即退出 0）
          mock（profile mock，e2e 用的确定性 LLM）
app 容器：nb-app-{slug}-r{seq}（nexbuild-app/{slug}:r{seq} 镜像，仅接 runtime 网络，无宿主端口）
data: deploy/data/{pgdata,redisdata,workspaces,releases,npm-cache,apps/{sha256(projectId) 前 16 位}}（宿主绑定挂载，见下；零 docker 卷）
networks: nexbuild_internal 172.31.240.0/24（internal:true，控制面）
          nexbuild_runtime 172.31.241.0/24（应用发布/反代）
          nexbuild_egress  172.31.242.0/24（worker/api/deployer 出网）
```

数据落盘位置（compose 用宿主目录绑定挂载，方便宿主进程/排障直接读写；`permissions` 一次性服务把
`workspaces`/`releases` 目录 chown 给 uid 1000）：

| 容器路径 | 宿主路径 |
| --- | --- |
| postgres `/var/lib/postgresql/data` | `deploy/data/pgdata` |
| redis `/data` | `deploy/data/redisdata` |
| api/worker/deployer `/data/workspaces` | `deploy/data/workspaces` |
| api/worker/deployer `/data/releases`（发布制品 + `.backups/`） | `deploy/data/releases` |
| worker `/npm-cache`（npm 缓存，`NPM_CONFIG_CACHE=/npm-cache`） | `deploy/data/npm-cache` |
| 已发布应用 `/data`（每个项目一份） | `deploy/data/apps/{sha256(projectId) 前 16 位}` |
| deployer `/data/apps`（同上，用于创建/清理/数据页签） | `deploy/data/apps` |

- **不使用任何命名卷**：compose 里没有顶层 `volumes:`，`docker compose up` 不会创建 `nexbuild_*` 卷（验证：`docker volume ls | grep nexbuild` 为空）。全栈与 `docker-compose.infra.yml` 都指向同一份 `deploy/data/*`，因此**两个栈不要同时跑**（postgres 会重复打开同一 PGDATA）。
- 首次 `up` 时 compose 以 root 创建这些绑定目录；`permissions` 一次性服务接着 `mkdir -p workspaces/releases/pgdata/redisdata/apps/npm-cache` 并把 workspaces/releases/apps/npm-cache `chown 1000:1000`（api/worker/deployer 以 uid 1000 写）。pgdata/redisdata 由官方镜像的 entrypoint 在 root 启动时自行 chown 给 999（首次 initdb 会写满目录）。
- **worker npm 缓存**：`deploy/data/npm-cache` 挂到 worker 的 `/npm-cache`（env `NPM_CONFIG_CACHE=/npm-cache`）。生成应用的 `npm install`（react/antd 体量）二次起命中缓存，从分钟级降到秒级。缓存可整目录删除（npm 自动重建）；属主必须是 uid 1000，否则容器内 npm 拒写。
- **重置 = 删目录**：`docker compose ... down && sudo rm -rf deploy/data`（`down -v` 已无意义，命名卷不再参与）。`deploy/data` 由 compose 以 root 创建、pgdata/redisdata 属主是容器 uid，宿主普通用户删不掉，需要 sudo。
- **备份/迁移**：数据都在宿主目录里，直接 `pg_dump`/`pg_basebackup -D deploy/data/pg-backup` 或 `tar czf` 整份 `deploy/data` 即可；应用数据备份由 deployer 写到 `deploy/data/releases/.backups/{sha256(projectId) 前 16 位}/`。
- **应用数据目录**：`NB_APP_DATA_HOST_DIR`（绝对路径）指向宿主上的应用数据树，默认由 deployer 从自己的 `/data/apps` 挂载点推导（compose 里 `./data/apps:/data/apps`）。每个项目占 `{该目录}/{sha256(projectId) 前 16 位}`（64 bit 哈希，与 workspace 目录同一套 sha256 约定），以宿主绑定方式挂进应用容器 `/data`；`nb_deployments.volume_name` 存的就是这个宿主目录（D4 的"卷名"列显示它）。删除动作 `remove + purgeVolume=true` 会 `rm -rf` 该目录（路径严格校验必须落在 `NB_APP_DATA_HOST_DIR` 内）。宿主 `docker volume ls` 因此永远是空的（应用容器不再创建命名卷）。
  - ⚠️ **不要用 uuid 前缀当目录名**：项目 id 是 uuidv7，前 32 bit 是毫秒时间戳，同一时间窗（约 65s）内创建的项目前缀相同——早期版本用前 8 位十六进制做目录名，导致同一窗口的项目共用一份 `/data`（数据串号，`purgeVolume` 会删掉邻居的数据）。现已改为哈希；**升级前的旧目录（形如 `deploy/data/apps/01a0a7ce`）里可能混有多个项目的数据**，协调器会把挂旧目录的容器判为 `storage-changed` 漂移并在下一轮重建到新目录，旧目录需要人工确认后再删除（全新安装不受影响）。
- `deploy/data/**` 已加入 `.dockerignore`（同时 `.gitignore` 里锚定的 `/deploy/data/` 规则已覆盖它：`git check-ignore -v deploy/data` 命中。**规则必须锚定**——曾经写成裸 `data/`，而 gitignore 的无前导 `/` 模式在任意层级匹配，结果把源码目录 `packages/platform-deployer/src/data/` 一起吞了，四个模块从未入库，fresh clone 构建 deployer 必失败）：pgdata 属主是容器内的 postgres uid，构建上下文一旦包含它，所有仓库根上下文镜像（api/worker/web/deployer）都会在 `load build context` 阶段报 `error from sender: permission denied`。

- api 与 worker 共享 `deploy/data/workspaces`、`deploy/data/releases`（宿主绑定目录，无命名卷）；**宿主只暴露 web `:3100` 一个端口**（web 页面、/api、/preview、/apps 全部经它访问）。postgres/redis/api（:8080）/deployer（:8090）都只在容器网络内部可达；本机调试 DB 时可临时恢复 compose 里注释掉的回环调试口（`127.0.0.1:5433` / `127.0.0.1:6380`，见 §9）。
- api/worker 镜像为单阶段布局：整仓在 `/app`，`PI_CLI_PATH=/app/packages/coding-agent/dist/bundle/cli.js`，`USER node`(uid 1000) 非 root；deployer 镜像为两阶段（只编译 shared+deployer，不带 pi 链），运行阶段仅 `/app/node_modules` + 两个包 + 基础运行时镜像源码。
- 资源限制：api 1cpu/1g，worker 4cpu/4g，deployer 1cpu/1g；所有服务 json-file 日志 20m×3。

## 1. 网络规划表（固定网段，不再依赖默认 bridge）

网段是**默认值**，可用 `NB_INTERNAL_SUBNET` / `NB_RUNTIME_SUBNET` / `NB_EGRESS_SUBNET` 覆盖。两种情况需要改：撞网（见 §9），
以及想提高发布容量——应用容器**不再分配固定 IP**，而是由 docker 的 IPAM 从 `nexbuild_runtime` 动态取址，所以
`NB_RUNTIME_SUBNET` 的大小就是"同时在线应用数"的上限（/24 ≈ 253，/16 ≈ 65533）。
`node scripts/setup-deploy-env.mjs` 会读取 `.env` 的实际取值，启动前报出冲突与容量。
预览并发容量不走网段：每个 worker 节点的预览端口段（默认 4100-4199，共 100 个）决定单节点并发预览数——纯前端每个占 1 个端口、全栈每个占 2 个（web+api）。单节点部署可直接在管理台"设置 → 容量与端口"调大预览段；显式设置 `PREVIEW_PORT_MIN/MAX` 环境变量的节点以环境变量为准（HA 节点发布宿主端口依赖它）。
不覆盖时下表与契约常量（`packages/platform-shared/src/constants.ts`）一致：

| 网络 | 网段 | 成员服务 | 说明 |
| --- | --- | --- | --- |
| `nexbuild_internal` | `172.31.240.0/24` | postgres / redis / api / worker / deployer / web / mock | `internal: true`：无出网，平台容器只能互访 |
| `nexbuild_runtime` | `172.31.241.0/24` | api / deployer / mock / 已发布应用容器 | 应用容器只接这一张网；容器名即 DNS 别名 |
| `nexbuild_egress` | `172.31.242.0/24` | worker / api / deployer | **出网专用**（非 internal）。`internal: true` 的网没有默认路由，只接 internal 的容器 DNS/外网全不通——worker 因此既连不上真实 LLM 供应商，也跑不了生成应用的 `npm install`（缺陷 B1）。这三是唯一需要出网的平台服务；postgres/redis/web/mock 与应用容器都不接这张网 |
| `nexbuild_edge` | 动态 | web（仅作宿主入口） | 见下方说明：Docker 对 `internal: true` 主网络的容器**完全不发布宿主端口**（实测 28.5.1：`docker port` 为空、宿主无监听），因此唯一发布宿主端口的 web 把 edge 放在 `networks` 列表第一位，internal 第二位。平台内部流量不走 edge：只有 web 接它，应用容器（runtime 网）无法访问（postgres/redis 已不再发布宿主调试口，随之退出 edge） |

- compose 用 `networks.<key>.name` 固定真实网络名（不是 `nexbuild_internal` 前缀拼接），`permissions`/`app-runtime` 用 `network_mode: "none"`（不需要网络），其余服务都显式声明 `networks:`。
- 端口发布与 internal 网络的坑：容器若以 `internal: true` 网络作为主网络，Docker 会静默丢弃 `ports:` 绑定（宿主上 `ss -ltn` 无监听、`curl localhost:3100` 连接被拒），所以 web 的主网络是 `nexbuild_edge`。排障时先看 `docker compose ps` 的 PORTS 列。验证：
  ```bash
  docker network inspect nexbuild_internal --format '{{range .IPAM.Config}}{{.Subnet}}{{end}} {{.Internal}}'
  # 172.31.240.0/24 true
  docker network inspect nexbuild_runtime  --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}'
  # 172.31.241.0/24
  docker network inspect nexbuild_runtime --format '{{range $k,$v := .Containers}}{{$v.Name}} {{$v.IPv4Address}}{{"\n"}}{{end}}'
  ```
- 应用容器 IPv4 由 **docker 的 IPAM 动态分配**（容器规格里不带 `IPAMConfig`）。原先"按项目确定性分配 `172.31.241.<100 + hash(projectId) % 100>`、冲突顺延到下一个空闲地址"的方案已删除：它把发布数量硬钉在一个 /24（约 250 个并发应用），而 api 的 `/apps/{slug}` 反代**始终按容器名解析**（`nb_deployments.container_name` + runtime 网 DNS 别名），从来没用到那个 IP。`nb_deployments.network_alias` 现在存容器名（即真正的 DNS 别名）；docker 实际分配的地址在管理台"资源清单"页签实时读取，并记进 `deployment.operation.succeeded` 事件的 result 供审计。
- 应用容器不映射宿主端口，只能经 api 的 `/apps/{slug}` 反代访问。
- `nexbuild_internal` 是 `internal: true`（无出网）：控制面流量只走它。需要出网的平台服务（worker/api/deployer）额外接 `nexbuild_egress`，不靠把 internal 放开。
- 应用容器（`nexbuild_runtime`）**保留出网能力**（P2 产品决定：生成的应用可能需要调用外部 API）。若运维要切断它：把 `nexbuild_runtime` 的 `ipam` 保留、加 `internal: true` 即可——**不会**影响 `/apps/{slug}` 反代，因为 api 也在 runtime 网上（容器名解析走的是该网内部 DNS，与出网无关）；代价是应用自身的外呼全部失效。`nexbuild_edge` 与宿主端口发布不受影响（web 的主网络是 edge）。

## 2. 部署器职责（packages/platform-deployer）

一个进程承担平台所有 Docker 交互（`specs/zhida/20-deployment.md` §2，安全基线 §7：只有它挂 docker.sock）：

1. 消费 `QUEUE_DEPLOY`（BullMQ，`splitQueueName` 约定，prefix `nb`，concurrency 1，`DeploymentJob{deploymentId,projectId,releaseId,action,operationId}`）。
2. 动作：`deploy` / `redeploy`（同镜像重建容器）/ `restart`（同样重建容器，因此容器 ID 变化且 `restart_count+1`；Docker 的 `POST /restart` 既不改 ID 也不改 RestartCount，无法观测）/ `start` / `stop` / `remove`（`purgeVolume=true` 才 `rm -rf` 该项目的应用数据目录，路径严格校验在 `NB_APP_DATA_HOST_DIR` 内）/ `backup`（走 Engine archive 接口把 `/data` 流式打成 `{RELEASES_DIR}/.backups/{sha256(projectId) 前 16 位}/{时间戳}.tar.gz`；不额外挂卷、不写应用卷、运行中也可备份，结果为热备 `hot:true`）。
3. 存储：应用数据一律用宿主目录 `deploy/data/apps/{sha256(projectId) 前 16 位}`（宿主绑定，零 docker 卷）；协调器发现容器仍挂着 docker 卷、或绑定的宿主目录与期望路径不一致（旧 uuid 前缀目录）时，按 `storage-changed` 漂移处理并重建到当前目录。
4. 构建：以 `{RELEASES_DIR}/{projectId}/{seq}/` 的 `static/`、`server/`、`manifest.json` 生成 tar 上下文（自实现 ustar/PAX writer，无新依赖），`POST /build` 出 `nexbuild-app/{slug}:r{seq}`，镜像 digest 写回 `nb_deployments.image_digest`。基础镜像 `nexbuild-app-runtime:1` 缺失时，deployer 用镜像内 `/opt/nexbuild/app-runtime-src`（与 `deploy/app-runtime.Dockerfile`、`deploy/app-runtime/serve.mjs` 同源）自动构建。
5. 状态回写：`nb_deployments`（observed_state/health/container_id/container_name/image_ref/image_digest/network_alias/volume_name/last_error/restart_count/last_reconciled_at）、`nb_deployment_operations`（queued→running→succeeded|failed，含 result/error）、项目当前会话的 `deployment.*` 事件（`operation.started/succeeded/failed`、`observed_state.changed`、`desired_state.changed`、`health.degraded`、`drift.detected`、`reconciled`）。
   永久失败降频：同一个部署的协调修复连续失败 `NB_RECONCILE_MAX_FAILURES`（默认 5）次后，降为每 `NB_RECONCILE_BACKOFF_MS`（默认 10 分钟）重试一次（否则无效镜像引用之类的永久错误会每 30s 重试并刷日志）；成功、或控制面意图变化（`row_version`/`desired_state`/`active_release_id` 变化）即重置；**队列里的用户操作不受此限制**。
   调试/第二个实例：`NB_RECONCILE_ENABLED=0` 只消费队列、不跑协调（孤儿清理按数据库作用域，两个 deployer 共用同一个 Docker 引擎时必须关掉，否则会把对方数据库里的容器当孤儿清掉）。同时共用 Redis 时要换 db（`REDIS_URL=redis://redis:6379/3`），否则两个实例会互相抢同一个队列的 job。

6. 协调器每 30s（`NB_RECONCILE_INTERVAL_MS`）：比对 desired 与 Docker 实测，漂移则起停/重建并写事件；另外兜住"发布路由"：当 `nb_deployments.active_release_id` 与 `nb_projects.active_release_id` 不一致（或项目已无活动版本而部署行仍为 online）时，按项目为准收敛（前者改写部署行版本、后者置 offline 并停容器），并发 `deployment.drift.detected` + `deployment.reconciled`；带 queued/running 操作的部署与 `desired_state=deleted` 一律跳过，绝不与进行中的部署抢锁；只操作带 `com.nexbuild.managed=true` 标签的资源，无标签容器仅报告不接管；被手工 `docker stop` 的应用容器 30s 内自动拉起。
7. 只读内部 API（供 platform-server 使用，容器无 socket，故所有 Docker 事实来自这里；**不发布宿主端口**）：

   | 端点 | 返回 |
   | --- | --- |
   | `GET /health/live` | 存活 + 引擎 API 版本 |
   | `GET /internal/deployments/{deploymentId 或 projectId}/resources` | `DeploymentResourcesDto`（网络/IP/卷/限额/标签/端口/环境变量，敏感 key 打码） |
   | `GET /internal/deployments/{id}/logs?tail=200` | `DeploymentLogsDto`（tail ≤1000） |
   | `GET /internal/deployments/{id}/data/files` | `DataFilesDto`（应用数据目录文件，≤200 个、顶层+一层、跳过 node_modules 等） |
   | `GET /internal/deployments/{id}/data/file?path=` | `DataFileContentDto`（json/csv/text ≤512KB；sqlite/二进制 content=null） |
   | `GET /internal/deployments/{id}/data/sqlite?path=` | `SqliteTablesDto`（node:sqlite 只读副本） |
   | `GET /internal/deployments/{id}/data/sqlite/rows?path=&table=&limit=&offset=` | `SqliteRowsDto`（limit ≤200） |

   `NB_INTERNAL_TOKEN` 非空时所有 `/internal/*` 需带 `x-nb-internal-token` 头；默认空值，仅靠网络隔离（compose 内 `http://deployer:8090`，api 侧环境变量 `NB_DEPLOYER_URL`）。
   读数据卷的实现：优先对应用容器执行 `GET /containers/{id}/archive?path=/data/…`（运行中或已停止都可用），容器不存在时临时起一个只读 helper 容器（以 `:ro` 绑定同一份应用数据目录、`network none`、`cap_drop ALL`），用完即删；**不使用宿主 `/var/lib/docker/volumes/...` 路径**（deployer 不挂宿主 docker 根目录）。归档流按 8MB/文件 512KB（sqlite 32MB）预算增量解析，超限即中断并标记 truncated，绝不写入应用数据目录。

### 关闭 deployer（无 Docker 的环境）

```bash
docker compose -f deploy/docker-compose.yml stop deployer          # 临时关闭
docker compose -f deploy/docker-compose.yml up -d --scale deployer=0   # 常驻不启动
# 或者只起需要的服务：docker compose -f deploy/docker-compose.yml up -d postgres redis api worker web
```

关闭后：`/apps/{slug}` 不再有新部署（api 返回 503/502），管理台"发布与运行"页的 resources/logs/数据页签返回上游不可用。worker 侧用 `RUNTIME_MODE=process`（`deploy/.env` 可覆盖，默认 `docker`）回退到 v1 行为——在 worker 容器内直接起 node 制品进程（端口 4300-4399），不需要 docker.sock。两种模式可并存验证：`RUNTIME_MODE=process` 时发布不写 `nb_deployments`，也不入队 `QUEUE_DEPLOY`。

## 3. 应用容器规格（20-deployment.md §2.3）

| 项目 | 值 | 说明 |
| --- | --- | --- |
| 名称 | `nb-app-{slug}-r{seq}` | slug 会转小写并做 docker 安全化处理 |
| 镜像 | `nexbuild-app/{slug}:r{seq}`（`FROM nexbuild-app-runtime:1`） | 每版本一镜像 |
| 标签 | `com.nexbuild.managed=true` / `.project` / `.release` / `.release_seq` / `.slug` / `.role=app` | 部署器只操作这些资源 |
| user / 根文件系统 | `node` / `read_only: true` + `tmpfs /tmp`(64m,noexec,nosuid) | |
| 能力 | `cap_drop: ALL` + `security_opt: no-new-privileges:true` | |
| 重启 | `unless-stopped` | 与 Docker 健康检查配合 |
| 限额 | `cpus=0.5` / `memory=512m`（含 swap 上限）/ `pids=256` | `.env` 的 `NB_APP_CPUS/NB_APP_MEMORY_MB/NB_APP_PIDS_LIMIT` |
| 健康检查 | `GET 127.0.0.1:3000/health/live`，15s/5s/3 次，start_period 20s | 由 `serve.mjs` 提供 |
| 挂载 | 宿主绑定 `deploy/data/apps/{sha256(projectId) 前 16 位}:/data`（部署器用 mkdir 0755 创建，属主 uid 1000 = 应用运行身份） | 应用数据/SQLite 持久化在这里；`backup` 动作经 Engine archive 流式打包到 `deploy/data/releases/.backups/{sha256(projectId) 前 16 位}/` |
| 网络 | 仅 `nexbuild_runtime`，别名=容器名；地址由 docker IPAM 动态分配（规格不带 `IPAMConfig`） | 无宿主端口映射；同时在线应用数上限 = 该网段容量（`NB_RUNTIME_SUBNET`，默认 /24 ≈ 253） |
| 环境变量 | 平台注入 `NODE_ENV=production`、`PORT=3000`、`HOME=/tmp`、`DATA_DIR=/data`（`APP_DATA_DIR_ENV`：应用持久化目录=绑定挂载点，应用自身 env 不可覆盖）+ 应用自身配置；`DATABASE_URL/REDIS_URL/JWT_SECRET/NB_*` 一律剥离 | 见 `APP_ENV_DENYLIST`；serve.mjs 把 DATA_DIR 透传给后端子进程 |

基础镜像 `deploy/app-runtime.Dockerfile` → `nexbuild-app-runtime:1`（node:24-alpine + `app-runtime/serve.mjs`：静态资源 + SPA 回退 + `/api/*` 与非常规路径反代到子进程后端 `server/server.js`(内部端口 3001) + `GET /health/live`；后端子进程反复崩溃时进程退出非 0，交给重启策略）。单独构建：

```bash
docker compose -f deploy/docker-compose.yml build app-runtime     # 等价 docker build -f deploy/app-runtime.Dockerfile -t nexbuild-app-runtime:1 deploy/
docker compose -f deploy/docker-compose.yml up -d                 # 也会自动构建并跑一次该一次性 service
```

发布运行时模式（`deploy/.env` 的 `RUNTIME_MODE`，api 与 worker 同时读取）：

| 值 | 行为 |
| --- | --- |
| `docker`（默认） | worker 只写 `nb_deployments.desired_state='online'` + 入队 `QUEUE_DEPLOY`；应用由 deployer 以容器托管，api 的 `/apps/{slug}` 反代到容器 |
| `process` | v1 回退：应用跑在 worker 进程内（端口 4300-4399），不需要 docker.sock；docker 模式下同样的发布流程不产生容器。无 Docker 环境/CI 用这个值 |

## 4. 前置条件


- Docker Engine ≥ 24 且带 `docker compose` v2（`docker compose version` 验证）。
- **构建需要出站 HTTPS**：pi 链构建时 `packages/ai` 会重新生成模型目录（访问 models.dev、openrouter.ai、integrate.api.nvidia.com、ai-gateway.vercel.sh）。离线环境无法构建镜像。
- 磁盘 ≥ 6GB（node:24-bookworm-slim + 整仓 + node_modules），内存建议 ≥ 6GB（worker 限 4g）。
- 宿主端口空闲：`3100`（web，**平台唯一对外端口**）；被占用时用 `WEB_PORT` 覆盖并同步 `PUBLIC_BASE_URL`，见 §9。postgres/redis 默认不发布宿主端口（仅容器网络内可达）。
- 三个固定网段（`172.31.240-242.0/24`）不能与本机已有网络重叠，见 §9（`setup-deploy-env.mjs` 会提前报出来）。
- Node ≥ 20，用于跑 `scripts/setup-deploy-env.mjs`（Linux/macOS/Windows 通用）。
- `openssl`（只在手工生成密钥时需要；脚本会自己生成 `JWT_SECRET`）。
- 已实测的宿主：Linux 原生 docker、Docker Desktop for Windows（Linux 容器模式，engine 28.5.1）。Docker Desktop 有两处与原生 Linux 不同，均已处理：`docker.sock` 在 VM 内是 `root:root 0660`（gid **0**，不是 `docker` 组），宿主绑定路径以盘符形式上报（`E:\repo\deploy\data\apps`，deployer 会规范化成反斜杠以匹配 Engine 的回显）。

## 5. 生成 .env（必做）

在仓库根执行一条命令：它会创建 `deploy/.env`、生成全新 `JWT_SECRET`、探测本机 docker socket 的 gid，
并在 `docker compose up` 之前把网段冲突报出来。

```bash
node scripts/setup-deploy-env.mjs
```

再补上管理员密码（脚本会一直提醒它为空）：

```bash
openssl rand -hex 12        # 把输出填到 deploy/.env 的 BOOTSTRAP_ADMIN_PASSWORD=
chmod 600 deploy/.env       # Linux/macOS
```

**换机器后无需重新探测任何 gid**——deployer 容器启动时自己读取 docker socket 的组 id 并加入，
`.env` 里没有宿主相关配置；脚本只需在新机器上跑一次以检查网段冲突（以及 rootless 等非标准
socket 路径）。

不用脚本时的手工等价步骤：

```bash
cd deploy
cp .env.example .env
openssl rand -hex 32              # 填到 JWT_SECRET=（.env.example 里那个是仓库公开值，绝不能直接用）
openssl rand -hex 12              # 填到 BOOTSTRAP_ADMIN_PASSWORD=
chmod 600 .env
```

说明：

- `JWT_SECRET` 不填时 compose 直接报错拒绝启动（`:?` 强校验）。
- `BOOTSTRAP_ADMIN_PASSWORD` 必填但 compose 不强制——留空则没有可用的管理员账号，登录页无法进入管理台。
- deployer 容器以 root 启动，进程自己探测并加入 socket 组后降权到 uid 1000（`privileges.ts`，`NB_DEPLOYER_DROP_PRIVS=0` 可关闭）；docker.sock 不可达时启动即失败（healthcheck 保持红），日志会给出排查提示
- `.env` 已被 `.gitignore` 与 `.dockerignore` 排除，不会进镜像/仓库。
- 其余变量（`WEB_PORT`、`POSTGRES_*`、`NB_*_SUBNET`、`WORKER_CONCURRENCY` 等）都有默认值，见 `.env.example` 注释。

## 6. 一键启动（生产/验收路径）

在仓库根执行（等价于 `cd deploy && docker compose up -d --build`）：

```bash
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build
```

首次构建实测约 2–5 分钟/镜像（npm ci ~30s、pi 链 ~15s，其余是层导出/解包；api 与 worker 共享 pi 链缓存层，web 共享 npm ci 层；deployer 不建 pi 链，最快；弱网或首次拉基础镜像会更久）。观察状态直到 postgres/redis/web/deployer 为 `healthy`：

```bash
# 发布应用用的基础镜像（可选：deployer 首次部署时会自行构建，这里只是提前做掉）
docker compose -f deploy/docker-compose.yml build app-runtime
```

```bash
docker compose -f deploy/docker-compose.yml ps
docker compose -f deploy/docker-compose.yml logs -f api      # Ctrl-C 退出
```

## 7. 首登流程

1. 打开 `http://localhost:3100` → 登录页。
2. 用 `.env` 里的 `BOOTSTRAP_ADMIN_USERNAME`（默认 `admin`）+ `BOOTSTRAP_ADMIN_PASSWORD` 登录。
3. 进入 `/admin`：配置供应商与模型（供应商 test 通过后再启用）、启用模板、按需打开注册开关。
4. 普通用户：注册（若开关打开）或由 admin 建号 → 登录 → 首页创建项目。

## 8. 健康检查约定

| 服务 | 检查 | 说明 |
| --- | --- | --- |
| postgres | `pg_isready` | 5s 间隔 |
| redis | `redis-cli ping` | 5s 间隔 |
| api | `GET http://127.0.0.1:8080/api/v1/health/live`（node fetch） | 10s 间隔、retries 6、start_period 30s；端点由 WS2 在 platform-server 实现，落地前 api 显示 unhealthy 属预期 |
| worker | 存在 `/tmp/nb-worker-alive` 文件 | **依赖 WS3**：platform-worker 需每 ~30s `touch /tmp/nb-worker-alive` 作为心跳；30s 间隔、retries 3、start_period 60s |
| web | `wget --spider http://127.0.0.1/` | nginx alpine 自带 busybox wget |
| deployer | 存在 `/tmp/nb-deployer-alive` 文件 | platform-deployer 每 30s 写一次心跳；docker.sock 不可达时启动即失败（healthcheck 保持红），日志会给出排查提示 |

## 9. 排障（常见故障）

- **端口占用**（`bind: address already in use`）：改 `.env` 的 `WEB_PORT=3101`（并同步 `PUBLIC_BASE_URL`），再 `up -d`。查占用：`ss -ltnp | grep 3100`。
- **目录权限**（api/worker 写 `/data/workspaces` 报 EACCES）：compose 的 `permissions` 一次性服务会在 api/worker 启动前创建 `deploy/data/{workspaces,releases,pgdata,redisdata,apps,npm-cache}` 并把 workspaces/releases/apps/npm-cache `chown 1000:1000`（node 用户），正常无需手工处理。若属主被改坏：
  ```bash
  docker compose -f deploy/docker-compose.yml down          # 停栈（保数据）
  sudo chown -R 1000:1000 deploy/data/workspaces deploy/data/releases deploy/data/apps deploy/data/npm-cache
  docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d
  ```
- **镜像重建**（代码更新后）：`docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build`；层缓存异常时加 `--no-cache` 重建单个镜像：`docker compose -f deploy/docker-compose.yml build --no-cache api`。
- **api 容器反复重启**：`logs api` 看栈。注意 platform-server/worker 入口若仍是占位代码（空模块），node 会立即退出、容器被 restart 策略反复拉起——这是代码未落地的信号，不是部署问题。
- **JWT_SECRET 未设置**：compose config/up 直接报 `JWT_SECRET must be set in deploy/.env`。
- **拉取基础镜像报 `failed size validation`**：registry mirror 缓存了脏 manifest（BuildKit `load metadata` 阶段失败）。先 `docker pull` 对应基础镜像（daemon 路径会换 mirror 重试），成功后再 build：`docker pull node:24-bookworm-slim nginx:alpine busybox:1.37 postgres:16-alpine redis:7-alpine node:24-alpine`。
- **api/worker 镜像构建失败在 tsgo 编译 platform-server/worker**：镜像内会全量编译 `platform-shared/server/worker`，其 `src` 由 WS2/WS3 并行开发——**镜像构建成功的前提是这些代码当前可编译**。先在本机 `npm run build --workspace @nexbuild/platform-server`（或 `platform-worker`）复现，把报错交给对应 lane 修复；deploy 侧不改 `packages/**`。
- **pi 链构建失败在 `generate-models`（网络）**：该步骤在线抓取 models.dev / openrouter.ai / integrate.api.nvidia.com / ai-gateway.vercel.sh，API 抖动时重试即可。注意 `packages/ai/src/providers/data` 已被 `.dockerignore` 排除：若它进入 COPY 层，generate-models 对旧数据目录的跨层 rename 会触发 overlayfs `EXDEV`；排除后数据在可写层内全新生成（这也是 fresh clone 能构建的原因——该目录 gitignore 不入库）。
- **bundle 步骤报 `The package "@esbuild/linux-x64" could not be found`**：npm 对 optionalDependencies 的下载失败是静默跳过（偶发网络问题）。重跑 build 即可；反复出现时 `docker compose -f deploy/docker-compose.yml build --no-cache api`。
- **`npm ci` 报 lockfile 不同步**（`package-lock.json` out of sync）：某个 workspace 的 `package.json` 改了依赖但 lockfile 没跟上。在仓库根执行 `npm install --package-lock-only --ignore-scripts` 刷新后重建。**D1 已为新增的 `packages/platform-deployer` 做了一次纯增量编辑**（只加 `node_modules/@nexbuild/platform-deployer` 链接与 `packages/platform-deployer` 条目，其他行逐字节不变），因为 `workspaces: ["packages/*"]` 会让任何缺条目的 workspace 都让 `npm ci` 直接失败。
- **改完 api 后 :3100 的 `/api/*` 返回 502（api 自己 `curl 127.0.0.1:8080/...` 是 200）**：nginx 在启动时静态解析 `api` 主机名并缓存 IP，`docker compose up -d` 重建 api（例如加了网络）后 web 容器仍指向旧 IP。`docker compose -f deploy/docker-compose.yml restart web` 即可。
- **web 起不来（`host not found in upstream "api"`）**：nginx 在加载配置时静态解析 `api` 主机名，api 容器必须已存在于 compose 网络。用整体 `up -d`（`depends_on` 保证顺序），不要绕过 compose 单独启动 web；`docker run` 单测 web 镜像时 `nginx -t` 报这个错属预期（compose 网络外没有 `api` 这个主机名）。
- **deployer 起不来：`permission denied ... EACCES` / socket 打不开**：宿主 `docker.sock` 是 `root:docker 0660`，容器内是 `root:<宿主docker组>`，而这个 gid **每台机器都不一样**（Linux 原生常见 989/999/1001，Docker Desktop 的 VM 内实测是 `root:root` 即 0，rootless docker 又不一样）。deployer 容器**默认以 root 启动**：进程自己 stat socket 的 gid、加入后降权到 uid 1000（`privileges.ts`），所以正常情况下无需任何配置，拷贝 `.env` 到新机器也不会踩坑。仍报 EACCES 时按序检查：
  1. socket 是否挂载：启动日志会报 "is not mounted"；
  2. 是否设置了 `NB_DEPLOYER_DROP_PRIVS=0` 或自定义 `user:`——此时必须自己 `group_add` socket 的宿主组（`stat -c %g /var/run/docker.sock`）；
  3. socket 不在标准路径（rootless 的 `$XDG_RUNTIME_DIR/docker.sock`、Colima/OrbStack/Rancher Desktop）：用 `DOCKER_SOCKET_HOST` + `DOCKER_SOCKET` 覆盖，或 `node scripts/setup-deploy-env.mjs --socket <path>`。
- **deployer 起不来：`cannot determine the HOST path of /data/apps`**：应用数据是宿主绑定，deployer 需要它的**宿主绝对路径**（默认从自己的 `/data/apps` 挂载点反推）。宿主路径风格两种都支持：Linux 的 `/srv/...` 与 Docker Desktop（Windows）上报的盘符路径 `E:\repo\deploy\data\apps`（会被规范化成反斜杠，以便与 Engine 回显的挂载源逐字节一致——漂移检测靠这个比较）。要显式指定就设 `NB_APP_DATA_HOST_DIR` 为绝对路径。
- **`docker compose up` 报 `Pool overlaps with other one on this address space`**：三个固定网段（`172.31.240-242.0/24`）与本机已有网络撞了——docker 自己的默认地址池就覆盖 `172.17.0.0/16..172.31.255.0/24`，有 VPN 或多个 compose 项目的机器很容易命中。`node scripts/setup-deploy-env.mjs` 会列出冲突项（本栈自己的网络自动排除）；在 `deploy/.env` 里改 `NB_INTERNAL_SUBNET` / `NB_RUNTIME_SUBNET` / `NB_EGRESS_SUBNET` 为任意空闲网段即可。改 `NB_RUNTIME_SUBNET` 同时会改变发布容量上限（见 §1），并让 compose 重建 `nexbuild_runtime`、协调器把已发布的应用容器重建一次（数据在宿主目录里，不丢）。
- **需要本机调试 DB/Redis**（psql/redis-cli/dev-platform.sh 直连）：主栈默认不发布 `127.0.0.1:5433`（pg）与 `127.0.0.1:6380`（redis）调试口。临时恢复：取消 `deploy/.env` 中 `POSTGRES_HOST_PORT`/`REDIS_STACK_HOST_PORT` 注释，并取消 compose 里 postgres/redis 的注释 `ports:` 块、把两者的 `networks` 改回 `[edge, internal]`（edge 为主网络才发布宿主端口），`up -d` 重建；用完改回。
- **deployer 日志停在 `waiting for nb_deployments`**：platform-server 的 `0003_deployments.sql` 迁移还没跑（D2 泳道）。deployer 会一直等待并且不消费队列（部署命令留在 Redis 里不丢），迁移落地后自动开始消费，无需重启。
- **部署失败 `runtime network nexbuild_runtime not found`**：栈是用老 compose（默认 bridge）起的，`docker compose ... up -d` 重建后才会创建固定网段的两张网络。
- **应用容器 unhealthy / 部署报 health check 超时**：`docker logs nb-app-{slug}-r{seq}` 看 `serve.mjs` 输出；`curl http://<容器IP>:3000/health/live`（宿主可用 `docker exec nexbuild-api-1 node -e "fetch('http://nb-app-...:3000/health/live').then(r=>r.text()).then(console.log)"`）。后端子进程反复崩溃会让容器退出非 0 并由 `unless-stopped` 反复重启——`nb_deployments.last_error` 与 `deployment.health.degraded` 事件会记录原因。
- **镜像/容器残留**：`docker ps -a --filter label=com.nexbuild.managed=true`；协调器只会清理带该标签的容器，30s 一轮。手工清某一版本：`docker rm -f nb-app-{slug}-r{seq}`（DB 行由协调器改写为 missing/重新部署）。
- **数据页签报 409 CONFLICT（"应用尚未部署或数据卷不存在"）**：该项目还没有成功部署过（既无容器也无数据卷），先做一次部署；数据读取优先用应用容器的 archive 接口，容器不存在时才起只读 helper。
- **postgres 起不来（`initdb: could not change permissions of directory` / `data directory has wrong ownership`）**：宿主绑定目录 `deploy/data/pgdata` 的属主必须是容器内的 postgres uid（默认 70/999 视镜像而定）。修法：`sudo chown -R 70:70 deploy/data/pgdata`（或删掉该目录重新 `up -d`，会让数据库重建）。
- **彻底重置**（含数据库）：`docker compose -f deploy/docker-compose.yml --profile mock down && sudo rm -rf deploy/data`（数据全在宿主目录，一条命令清空；命名卷已不使用，`down -v` 无意义。`deploy/data` 属主是 root/容器 uid，需要 sudo），慎用。

## 10. 本机开发流程（不起 api/worker/web 容器）

推荐一键方式（用全栈 compose 起 postgres+redis；平台代码直接在宿主跑，热重载、好调试）。**前提**：主栈默认不发布宿主调试口 5433/6380，先按 §9“需要本机调试 DB/Redis”临时恢复（或改用下方 dev-up.sh 的 infra compose，注意其 redis 口为 6379）：

```bash
scripts/dev-platform.sh             # infra + api(:8080) + worker + web(:5173)，Ctrl-C 停三个宿主进程
scripts/dev-platform.sh --down      # 退出时顺带停掉 postgres/redis 容器
scripts/dev-platform.sh --deployer  # 额外在宿主跑 deployer（走 /var/run/docker.sock，api :8090）
```

- 数据目录：仓库根 `.data/workspaces`、`.data/releases`；日志带 `[api]/[worker]/[web]` 前缀。
- bootstrap 管理员：`admin / admin123456`（脚本内置，仅限本机开发）。
- 无需 `deploy/.env`：compose 解析整份文件时 api/worker 的 `JWT_SECRET:?` 也会求值，脚本已内置 dev 回退值（手动 `docker compose -f deploy/docker-compose.yml up -d postgres redis` 则需要 `deploy/.env` 或先 `export JWT_SECRET=...`）。
- 首次需先构建 pi 链（缺 `packages/coding-agent/dist/bundle/cli.js` 时脚本会警告）：`npm ci --ignore-scripts && npm run build`（需要出站网络）。
- 加 mock 模型：`node scripts/mock-provider.mjs 18099`，baseUrl `http://127.0.0.1:18099/v1`（见 §11）。
- 脚本会幂等创建固定网络 `nexbuild_internal`/`nexbuild_runtime`（与 compose 一致），宿主进程与 docker 模式的应用容器才在同一张 runtime 网上。
- dev 默认 `RUNTIME_MODE=process`（发布走 worker 内 v1 进程运行时，不需要 docker.sock）。要验证 docker 模式：`RUNTIME_MODE=docker scripts/dev-platform.sh --deployer`——deployer 在宿主运行（宿主用户在 docker 组内），读写同一份 `.data/releases`；注意宿主 api 无法解析容器名，只能用容器 IP 访问已发布应用，完整验证 `/apps` 反代请用 §6 的全栈 compose。

最小替代（只起 infra、手动逐终端跑；redis 调试口为 6379）：

```bash
scripts/dev-up.sh           # 起 infra（docker-compose.infra.yml：127.0.0.1:5433 / 127.0.0.1:6379，数据同样落在 deploy/data/{pgdata,redisdata}）并打印启动命令
scripts/dev-infra-down.sh   # 停 infra（加 -v 连数据一起删）
```

注意：两种流程**不要同时跑**（共用 `deploy/data/pgdata` 同一份 PGDATA；若恢复了 §9 的调试口映射，还会同时占用宿主 5433）。dev-up.sh 打印的手动命令需要的环境变量（`DATABASE_URL=postgres://nexbuild:nexbuild@127.0.0.1:5433/nexbuild`、`REDIS_URL=redis://127.0.0.1:6379`、`JWT_SECRET`（worker 用它派生 provider api_key 解密密钥）、`PI_CLI_PATH`、`PLATFORM_EXT_PATH`、`WORKSPACES_DIR=$PWD/.data/workspaces`、`RELEASES_DIR=$PWD/.data/releases` 等）以脚本输出为准。

infra compose 单独验证：`docker compose -f deploy/docker-compose.infra.yml config && docker compose -f deploy/docker-compose.infra.yml up -d`。

## 11. 端到端测试（mock 模型）

无真实 API key 时用确定性 mock LLM（`scripts/mock-provider.mjs`，OpenAI 兼容）。它挂在 compose profile `mock` 后面，**正常部署永远不会启动它**：

```bash
docker compose --env-file deploy/.env -f deploy/docker-compose.yml --profile mock up -d
```

- compose 网络内地址：`http://mock:18099/v1`（api/worker 容器可直接访问）。
- 管理台供应商配置：api 类型 `openai-completions`，baseUrl `http://mock:18099/v1`，apiKey `mock`；模型 id `mock-model`，启用并设为默认。
- mock 行为：非 tool 消息 → 发起 `write(index.html/README.md)` 工具调用；tool 结果 → 输出收尾文本。可完整走通 生成→预览→发布 管线。
- 本机开发（非 Docker）直接 `node scripts/mock-provider.mjs 18099`，baseUrl 用 `http://127.0.0.1:18099/v1`。
- 只停 mock：`docker compose -f deploy/docker-compose.yml --profile mock stop mock`。

## 12. 文件清单

| 文件 | 用途 |
| --- | --- |
| `docker-compose.yml` | 全栈（permissions/postgres/redis/api/worker/web/deployer + 一次性 app-runtime + 可选 mock profile） |
| `docker-compose.infra.yml` | 仅 postgres+redis，本机开发用 |
| `Dockerfile.api` / `Dockerfile.worker` / `Dockerfile.web` | 三镜像，构建上下文=仓库根（compose 内 `context: ..`） |
| `Dockerfile.deployer` | deployer 镜像（两阶段：只编译 shared+deployer；运行阶段带基础运行时镜像源码 `/opt/nexbuild/app-runtime-src`） |
| `app-runtime.Dockerfile` + `app-runtime/serve.mjs` | 发布应用基础镜像 `nexbuild-app-runtime:1`（构建上下文=`deploy/`） |
| `nginx/web.conf` | SPA + /api、/preview（WS）、/apps 反代，SSE 关 buffering |
| `nginx/external-proxy.conf.example` | 外部 nginx 反代示例（另一台服务器把整站或任意子路径转发到 web 入口，见 §13） |
| `.env.example` → `.env` | 部署配置模板/实值 |
| `../scripts/setup-deploy-env.mjs` | **换机器必跑**：生成/补丁 `deploy/.env`（含全新 `JWT_SECRET`）、探测本机 docker socket 的 gid、报网段冲突 |
| `../scripts/dev-platform.sh` | 本机开发一键：infra + api/worker/web 宿主进程（推荐） |
| `../scripts/dev-up.sh` / `dev-infra-down.sh` | 本机开发最小替代：仅起停 infra compose |

镜像构建要点（api/worker 前缀层逐字节一致，共享 BuildKit 缓存）：`COPY . .`（--chown node）→ `npm ci --ignore-scripts` → 删除 gitignored 的 `packages/ai/src/providers/data`（避免 overlayfs 跨层目录 rename 报 EXDEV；数据由构建时联网重新生成）→ `npm run build`（pi 链，**需要出站 HTTPS** 重新生成模型目录，产出 `packages/coding-agent/dist/bundle/cli.js`）→ platform 包构建（shared→server / shared→worker / shared+web vite）。api/worker 基于 node:24-bookworm-slim 单阶段整仓 `/app`（worker 额外 apt 装 git/ripgrep/procps）；web 运行阶段为 nginx:alpine。全部 `USER node` 非 root。**v1 已知限制**（架构负责人批准）：worker 用 slim 基础镜像，不含 python3/make/g++——默认模板生成纯 JS 的 Vite/React 应用不受影响，但需要 node-gyp 原生编译的依赖会在 worker 内安装失败；届时再评估换 node:24-bookworm。

## 13. 经外部反向代理部署

平台部署在 A 机，用户经 B 机的 nginx 反代访问（域名指向 B 机）。以单端口收敛现状为基线：B 机只需把某个域名的 `/`（或任意子路径 `/nexbuild/` 剥前缀）转发到 A 机的 `WEB_PORT`（默认 3100，web 容器），**平台代码零修改、无绝对地址配置、无公共路径变量**——前端用相对 base（vite `./`）+ hash 路由构建，API/SSE/生成应用 `/apps/{slug}` 全部以相对当前文档解析、由浏览器自动补上任意挂载前缀；预览 iframe 同样相对加载，预览内容（vite dev server 生成的 HTML/JS/CSS）由 api 在代理时改写成文档/模块相对地址（见 §13.1 末段），因此预览的模块加载与 HMR WebSocket 也都落在同一前缀内。

前置条件：

- A 机按 §5/§6 正常起栈，`WEB_PORT` 对 B 机网络可达。
- B 机 nginx ≥ 1.14；复制 `deploy/nginx/external-proxy.conf.example`，改 `server_name` 与 `proxy_pass` 里的 A 机地址，`nginx -t && nginx -s reload`。
- 在 A 机 `deploy/.env` 设 `TRUST_PROXY_HOPS=2` 后重建 api（`up -d`）。两级 nginx（B → web.conf 内部 nginx）都可信地追加 XFF；不改的话 `req.ip` 恒为内部 nginx，按 IP 的限流会退化成全平台共享一个桶（默认登录 5 次/分钟会被误伤）。

说明：

- **https 由外部终结**：证书只在 B 机；B→A 之间是 http（内网/专线）。api 侧拿到的 `X-Forwarded-Proto` 会被内部 nginx（`web.conf` 的 `proxy_set_header X-Forwarded-Proto $scheme`）覆盖为 http，因此 `nb_app_access` cookie 不会带 `Secure` 标志——https 页面照常接受，功能无损。不改 `web.conf` 的理由：改用 `$http_x_forwarded_proto` 会让任何能直连 3100 的人伪造协议头，得不偿失。
- **cookie/token 无需额外配置**：登录是 localStorage + `Authorization: Bearer`（无 cookie 会话）；`nb_app_access` cookie 不写死 `Domain`（默认宿主域，即外部域名）、`Path=/`、`SameSite=Lax`，经反代照常工作。`Path` 恒为 `/`（不随挂载前缀收窄）是前缀无关的取舍：token 已带 `HttpOnly`+`SameSite=Lax` 且同域下发，放弃 Path 收窄带来的额外隔离风险可控，换来的是零前缀配置。
- **`PUBLIC_BASE_URL`/管理台“平台公共 URL”无需修改**：运行时没有任何代码用它拼接用户可见链接（UI 的复制链接均由浏览器按当前 origin 生成），它只是引导默认值/日志字段。
- **根路径与子路径均零配置**：`location /` 整站转发，或 `location /nexbuild/` 剥前缀转发（见下节 13.1）都无需任何平台侧变量。
- **不要在外部 nginx 加 `X-Frame-Options`/`frame-ancestors`**：预览依赖同源 iframe（内部 nginx 已对 `/preview/` 设 `frame-ancestors 'self'`），外层再加会破坏预览。
- 已审计无需改动的点：服务端无 3xx/绝对 URL（DTO/事件/下载链接全相对）；CORS 默认反射（同域反代下不触发）；发布应用容器 `serve.mjs` 纯相对路径；worker 冒烟检查用容器内部地址，不面向浏览器。
- **预览无需外部 nginx 任何额外 location**：预览内容由 api 代理时按响应改写（`packages/platform-server/src/proxy/preview-relative.ts`），vite dev 生成的根绝对地址一律变为相对地址，HMR 的 ws 路径也随之落在挂载前缀内。根路径部署下这些改写是等价变换，行为与之前完全一致。

### 13.1 子路径前缀挂载（外部 `/nexbuild/` → 平台根路径）

机制：外部 nginx **剥前缀**转发（`location /nexbuild/ { proxy_pass http://平台:3100/; }`，末尾斜杠是关键），平台内部看到的仍是根路径——**服务端、内部 nginx、镜像、容器全部零改动，无任何环境变量**。

为什么零配置：前端产物用相对 base（vite `./`）构建 + hash 路由，所有静态资源、API/SSE、预览 iframe、`/apps` 打开与复制链接都是**相对当前文档**的路径（`packages/platform-web/src/lib/rel-url.ts`），浏览器按文档所在目录（即挂载前缀）自动补全，因此同一份镜像天然服务任意前缀，无需启动期注入或重建。

外部 nginx 片段（完整示例见 `deploy/nginx/external-proxy.conf.example` 文末「子路径模式」段）：

```nginx
location = /nexbuild { return 301 /nexbuild/; }
location /nexbuild/ {
    proxy_pass http://平台服务器IP:3100/;   # 末尾斜杠剥前缀，不能省
    # 透传头 / WS 升级 / buffering off 等与根路径模式相同
}
```

两个使用注意：

- **访问入口必须带尾斜杠**（`example.com/nexbuild/`，而非 `/nexbuild`）：相对资源解析以文档所在目录为 base，缺尾斜杠会让浏览器把 `/nexbuild` 当文件名、资源 base 退回根路径。上方 `location = /nexbuild` 的 301 正是为此兜底。
- **URL 形态为 `/前缀/#/路由`**（hash 路由）：如 `example.com/nexbuild/#/apps/foo`。hash 段不发给服务器，刷新/深链都落在同一静态文档上，反代无需为前端路由做任何 rewrite。

其他说明：

- 生成应用的 `/apps/{slug}/` 链接由前端相对派生，自动落在同一前缀内；更换前缀只需改外部 nginx 的 `location` 值并 reload，平台镜像与容器完全不用动。
- `nb_app_access` cookie 的 `Path` 恒为 `/`（见 §13 说明），与前缀无关，私有应用登录态在任意挂载前缀下照常工作。

预览链路为什么也要改写（服务端唯一不能只靠「前端相对地址」解决的 lane）：worker 的 vite dev server 必须挂在平台自己的绝对路径上才能路由（`base = /preview/{id}/`），它生成的一切地址都是「base + 路径」的根绝对形式——`index.html` 的 script/link、模块的 import 说明符、注入 CSS 的 `url()`、HMR 客户端自身的 base 常量。剥前缀反代下这些地址会被解析到前缀之外而 404（iframe 空白）。api 的预览代理因此在转发响应时按出现位置改写：

- 文档 / 注入 CSS / 资源模块的导出值 → **文档相对**（`./src/main.tsx`、`url("./logo.png")`）——这些值最终由文档（即挂载点）解析；
- import 说明符与 `new URL(..., import.meta.url)` → **模块相对**（`./dep.ts`、`../@vite/client`）——由模块自身 URL 解析，而模块 URL 自带前缀；
- 裸 base 常量（vite HMR 客户端、`import.meta.env.BASE_URL`）→ **运行时表达式** `(new URL("../", import.meta.url).pathname)`——客户端会把这个值直接拼进 ws 地址与 HMR 模块地址，换成相对字符串会拼出非法地址，表达式则按模块 URL 算出带前缀的绝对 base。

实现与用例：`packages/platform-server/src/proxy/preview-relative.ts`、`test/preview-relative.test.ts`（用例取自真实 vite dev 输出）。**旧发布产物需重新发布**：此前发布构建注入的是绝对 base（`/apps/{slug}/`），这类产物在子路径前缀下仍会 404，重新发布一次即可（现已改为注入相对 base `./`，slug 与数据不变）。
