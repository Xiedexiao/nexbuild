# NexBuild 多机部署（企业级高可用编排）

`deploy/ha/` 是 NexBuild 的**多主机**编排：一个控制面（负载均衡 + N 个无状态 api 副本）、若干工作节点
（每节点一个 worker + 一个 deployer + 若干已发布应用容器）、以及外部的共享 Postgres/Redis/对象存储。

单机交付栈 `deploy/docker-compose.yml` **原样保留、不做任何修改**，两套编排互不干扰（见 §9）。

这套编排的定位要说清楚：它把平台里**已经写成集群语义的部分**（节点注册表、按节点转发的部署队列、
对象存储交接发布制品、api 副本无状态）用 compose 表达出来，并把**尚未做到高可用的部分**如实列在 §8。
它不是"装上就永不宕机"，而是"控制面可横向扩容、生成与发布算力可逐台加机器、任何一台工作节点故障
不影响其它节点"。

## 1. 文件清单

| 文件 | 用途 | 跑在哪台主机 |
| --- | --- | --- |
| `docker-compose.control.yml` | `lb`（nginx 负载均衡）+ `api` × N 副本；不含数据库 | 控制面主机（可多台，见 §8-1） |
| `docker-compose.node.yml` | `permissions`（一次性 chown）+ 节点本地 `api`（/apps 与工作区读取的转发接收端，不进 LB）+ `worker` + `deployer` + `app-runtime`（一次性构建基础镜像） | 每台工作节点 |
| `docker-compose.data.yml` | 可选：单实例 Postgres + Redis（**不是** HA 数据库，理由写在文件头；托管接入见 §12） | 数据层主机，或直接用托管服务 |
| `docker-compose.registry.yml` | 可选：私有镜像 registry（registry:2 + htpasswd），加速换机恢复与平台镜像分发（§12-4） | 任意所有节点可达的主机 |
| `nginx/lb.conf` | 负载均衡配置：`upstream nb_api`、四条 location、`/metrics` 拒绝、XFF 透传、回环 :9090 抓取口 | 随控制面镜像挂载 |
| `.env.example` → `.env` | 全部变量；每项标注作用域（`[全集群]` / `[每机]` / `[控制面]` / `[节点]` / `[数据层]`） | 每台主机一份，内容不同 |

三份 compose 都带 `name:`（`nexbuild-ha-control` / `nexbuild-ha-node` / `nexbuild-ha-data`，
registry 栈是 `nexbuild-ha-registry`），因此与单机栈的 `name: nexbuild` 不会互相覆盖容器/网络命名空间。

## 2. 拓扑

```
                                     外部共享服务（不在任何 compose 栈里，或用 docker-compose.data.yml）
                        ┌──────────────────────────────────────────────────────────────┐
                        │  Postgres (DATABASE_URL)     Redis (REDIS_URL)               │
                        │  对象存储 S3 兼容 (NB_OBJECT_STORE_*)：发布制品 artifact.tar    │
                        └───────────────▲──────────────────────────────▲───────────────┘
                                        │                              │
      浏览器 ──HTTP(S)──┐               │                              │
                        ▼               │                              │
   ┌─────────────────────────────────────────────┐                     │
   │ 控制面主机  (nexbuild-ha-control)            │                     │
   │   lb  nginx  宿主 :80（:443 可选）, 回环 :9090 │                     │
   │     ├─ /            SPA 静态                 │                     │
   │     ├─ /api/  ┐                              │                     │
   │     ├─ /preview/ ├─> upstream nb_api         │                     │
   │     ├─ /apps/  ┘     (轮询，无 sticky)       │                     │
   │     └─ /metrics  -> 404（公网）              │                     │
   │   api × N（platform-server，无状态副本）      │                     │
   │     └─ 不接 nexbuild_runtime（见 §3-4）      │                     │
   └───────┬───────────────────────┬──────────────┘                     │
           │ HTTP                  │ HTTP                               │
           │ /preview 二跳          │ /internal/* 读资源/日志/数据         │
           ▼                       ▼                                    │
   ┌───────────────────────────────────────────────────────┐              │
   │ 工作节点 A  (nexbuild-ha-node，NB_NODE_ID=node-a)      │              │
   │   worker      宿主 4100-4199（预览）/4300-4399（process）│             │
   │   deployer    唯一挂 docker.sock；宿主 8090（默认回环）   │             │
   │   app-runtime 一次性构建 nexbuild-app-runtime:1         │              │
   │   nb-app-{slug}-r{seq} × M   ← 只在 nexbuild_runtime   │              │
   │   本地盘 ${NB_DATA_ROOT}/{workspaces,releases,apps,npm-cache}          │
   └───────────────────────────────────────────────────────┘              │
   ┌───────────────────────────────────────────────────────┐              │
   │ 工作节点 B  (NB_NODE_ID=node-b) …… 同上，各自唯一的 id/URL │────────────┘
   └───────────────────────────────────────────────────────┘
```

跨节点没有任何 L2 假设：**节点之间只通过可路由的 HTTP URL 通信，共享状态只走 Postgres/Redis/对象存储**。
不使用 Docker Swarm / overlay 网络（理由见 §3-1）。

## 3. 为什么这样切分（代码依据）

### 3-1 bridge 网络不跨主机，而集群模型代码里已经有了

compose 的 bridge 网络只在本机的一个 network namespace 里有效，跨主机要么 overlay（Swarm）要么路由。
本项目没有选 Swarm，因为**集群能力是写在业务代码里的**，不需要编排层提供网络魔法：

- `nb_deploy_nodes`（`packages/platform-shared/src/schema.ts`）每节点一行：
  `id`(=NB_NODE_ID) / `api_url` / `deployer_url` / `status`(online|stale|draining) /
  `capacity` / `active_deployments` / `last_heartbeat_at`。
- deployer 每 `NB_NODE_HEARTBEAT_MS`（默认 30s）用
  `upsertNodeHeartbeat()`（`packages/platform-deployer/src/deploy/nodes.ts`）重新注册自己。
  心跳跑在**独立定时器**上而不是协调循环里，因此 `NB_RECONCILE_ENABLED=0` 的实例依然在册、依然可被调度；
  `status` 列**从不**由心跳写入——stale 由读方从 `last_heartbeat_at` 推导，所以重启不会误清运维设的 draining。
- 部署命令按节点分流（`packages/platform-shared/src/constants.ts` 的 `deployQueueName()`）：
  - `nb:deploy`（intake 队列）：worker 发布时投递到这里（`platform-worker/src/publish/deploy.ts`），
    **谁空谁抢**，抢到即把 `nb_deployments.node_id` 认领给自己 —— 天然的负载均衡；
  - `nb:deploy:{nodeId}`：已经落位的部署（restart/redeploy/stop/remove/backup）必须回到
    **持有该容器和应用数据的那台机器**，因此 api 的 `addDeployment(job, { nodeId })`
    （`platform-server/src/lib/queues.ts`）与 deployer 的 `forwardToNode()` 都按 `node_id` 定向投递；
    每个 deployer 同时消费 intake 队列和自己的队列（`platform-deployer/src/index.ts`）。
- 协调器只修**自己拥有的行**，孤儿清理按数据库作用域；这就是"同一 daemon 上不能有第二个开协调器的
  deployer"的原因（见 §5-3）。

结论：HA 拓扑 = **每台主机各跑一份自己的 compose 栈**，节点身份靠环境变量声明，节点之间靠
`api_url` / `deployer_url` 两个 HTTP 端点互相寻址。

### 3-2 api 副本为什么可以无状态扩容

不需要 sticky session，这是代码性质而不是配置约定：

- 认证是 JWT（HS256 + `JWT_SECRET`），服务端没有会话表；
- 限流（`nb:login:{ip}`、通用 API 预算）、幂等键（`nb:idem:{key}`）、取消标志（`nb:cancel:{turnId}`）
  全在 Redis，所有副本共享；
- SSE 的事件体回源 Postgres（`nb_events`，按 `conversation_id + sequence` 重放），
  新事件通知走 Redis pub/sub（`nb:conv:{conversationId}`）——
  所以浏览器断线重连被轮询到另一个副本，也只是换个进程重放同一份事件；
- 首启 seed 用 `onConflictDoNothing`（`platform-server/src/db/seed.ts`），N 个副本同时首启不会互相打死。

因此 `deploy.replicas: N`（或 `up --scale api=N`）就够了，不需要会话亲和。

### 3-3 worker 为什么不能"多副本"，只能"多节点"

worker 绑在三样本机资源上：workspace 目录（本地盘）、预览端口段 4100-4199、
`RUNTIME_MODE=process` 的发布端口段 4300-4399。同一主机跑两个 worker，两个进程会分配到同一个预览端口。
所以扩容单位是**节点**：一台主机 = 一个 worker + 一个 deployer + 一个唯一的 `NB_NODE_ID`。
`WORKER_CONCURRENCY` 调的是单节点内的并发轮数，不是副本数。

### 3-4 api 副本为什么不接 `nexbuild_runtime`

已发布应用容器只挂在**它所在节点**的 runtime 网上，bridge 网络不跨主机，控制面 api 接了也没用。
跨节点的应用路由是"二跳"：控制面 api 从 `nb_deploy_nodes` 找到目标节点的 `api_url`，
把 `/apps/*` 转给那台节点上的 api，由它在本机 runtime 网内按容器名解析。
该转发已实现：`platform-server/src/lib/nodes.ts` 的 `resolveNodeRoute()` 比较
`nb_deployments.node_id` 与自己的 `NB_NODE_ID`（相等 → 本地直拨容器名，这个相等关系就是防环机制），
`src/apps/serve.ts` 在 mismatch 时转发原始路径。接收端就是 `docker-compose.node.yml` 里的节点本地
`api` 服务（与同节点 deployer 共用同一个 `NB_NODE_ID`）。
控制面副本因此只接 `nexbuild_ha_control`，不接任何节点的 runtime 网。

同一个 `resolveNodeRoute` 还承担 **workspace 读取路由**：worker 认领一轮生成时把本机
`NB_NODE_ID` 写进 `nb_projects.node_id`，控制面 api 收到文件树（`GET /projects/:id/files`）、
数据浏览器（workspace 分支）、导出（`/export`、`/export/download`）请求且 `node_id` 指向别的节点时，
经 `forwardWorkspaceRead()` 把原始请求（含 Authorization 头，同一集群同一 JWT secret）转发到该节点的
api——它挂着本机 `workspaces:ro`、跑同一套路由代码，自己再跑一遍鉴权后从磁盘应答。
`node_id` 为 NULL（从未生成过）时回落到本地 `WORKSPACES_DIR`，单机行为不变。

### 3-5 对象存储是多机的前提

发布制品的交接完全靠它：worker 把 `{static/, server/, manifest.json}` 打成一个 tar 上传
（`platform-worker/src/publish/artifact-store.ts`，key = `{prefix}/releases/{projectId}/{seq}/artifact.tar`），
另一台主机的 deployer 下载并解包到临时目录再构建镜像
（`platform-deployer/src/build/fetch.ts`）。
`NB_OBJECT_STORE_ENDPOINT`/`BUCKET` 任一为空时两边都退回本地 `RELEASES_DIR`——
单机可行，多机表现为"发布在非发布节点上永远构建不出镜像"。**先建 bucket，再加节点。**

## 4. 启动顺序

前置：每台主机都有仓库源码 + Docker Engine ≥ 24 + compose v2 + 出站 HTTPS（镜像构建时 pi 链会联网
重新生成模型目录）。无需探测任何 gid：deployer 容器启动时自己读取 docker socket 的组 id 并加入。

### 4-0 准备密钥（一次）

```bash
openssl rand -hex 32      # JWT_SECRET
openssl rand -hex 32      # NB_ENCRYPTION_SECRET（强烈建议设置，见 §5-4）
openssl rand -hex 16      # POSTGRES_PASSWORD / REDIS_PASSWORD（纯十六进制，URL 里不用转义）
```

### 4-1 数据层

用托管服务（RDS/Aurora/Cloud SQL + ElastiCache/MemoryStore）就跳过本步，只把 `DATABASE_URL`/`REDIS_URL`
填好。自建：

```bash
cp deploy/ha/.env.example deploy/ha/.env       # 在数据层主机上，填 [数据层] 段
docker compose -f deploy/ha/docker-compose.data.yml up -d
docker compose -f deploy/ha/docker-compose.data.yml ps   # 等到 postgres/redis 都 healthy
```

`POSTGRES_MAX_CONNECTIONS` 必须**先按 §5-2 的算术定好**再启动（它是启动参数，改它要重启数据库）。
Redis 侧 `maxmemory-policy` 已被编排硬编码为 `noeviction`（BullMQ 的硬性要求），不要改。

### 4-2 对象存储

```bash
mc mb myminio/nexbuild            # 或 aws s3 mb s3://nexbuild
# 生成一对只有该 bucket 读写权限的 key，填进 NB_OBJECT_STORE_ACCESS_KEY/SECRET_KEY
```

### 4-3 控制面

```bash
cp deploy/ha/.env.example deploy/ha/.env       # 控制面主机上，填 [全集群] + [控制面] 段
chmod 600 deploy/ha/.env
docker compose -f deploy/ha/docker-compose.control.yml up -d --build
docker compose -f deploy/ha/docker-compose.control.yml ps
curl -sS http://127.0.0.1:9090/metrics | head -20            # 回环抓取口，应看到 nb_build_info
curl -sS http://127.0.0.1/api/v1/health/live                 # 经 LB 的存活探针
curl -sSI http://127.0.0.1/metrics | head -1                 # 必须是 404（边缘拒绝，见 lb.conf）
# 就绪探针（含 PG + Redis 检查）被 lb.conf 在边缘拒掉了（响应体会带原始驱动错误串），
# 所以从控制网内部看：
docker compose -f deploy/ha/docker-compose.control.yml exec api \
	node -e "fetch('http://127.0.0.1:8080/api/v1/health/ready').then(r => r.text()).then(t => console.log(t))"
# 期望 {"ok":true,"postgres":true,"redis":true,...}；也可以直接查库连通性：
docker compose -f deploy/ha/docker-compose.control.yml logs api | grep -i "platform-server ready"
```

### 4-4 工作节点（逐台加入，可重复执行）

```bash
# 1) 把仓库放到新节点（git clone 或 rsync），构建镜像需要出站 HTTPS
# 2) 检查本机网段冲突（脚本只作诊断；无需探测任何 gid，deployer 自动加入 socket 组）
node scripts/setup-deploy-env.mjs --dry-run
# 3) 准备本机的 .env：从已上线节点复制，然后只改 [每机] 那几项
cp deploy/ha/.env.example deploy/ha/.env && chmod 600 deploy/ha/.env
#    NB_NODE_ID=node-c  NB_NODE_ADVERTISE_HOST=10.0.0.13
#    NB_NODE_API_URL=http://10.0.0.10:8080  NB_NODE_DEPLOYER_URL=http://10.0.0.13:8090
#    NB_DATA_ROOT=/var/lib/nexbuild
# 4) 起栈
docker compose -f deploy/ha/docker-compose.node.yml up -d --build
# 5) 验证节点已注册（在任意能连数据库的机器上）
psql "$DATABASE_URL" -c 'select id, api_url, deployer_url, status, capacity,
       active_deployments, last_heartbeat_at from nb_deploy_nodes order by id;'
```

`last_heartbeat_at` 在 3 个心跳周期内即为在册；`nb_deploy_nodes` 里没有这一行就说明
`NB_NODE_ID` 没生效（多半是 `.env` 没被读到，或用了别的节点的 `.env`）。

加入节点**不需要动控制面**：新节点的 deployer 一上线就开始抢 intake 队列 `nb:deploy` 里的活，
心跳把 `api_url`/`deployer_url` 注册进 `nb_deploy_nodes`，此后管理台的资源/日志/数据页签
（按 `nb_deployments.node_id` 逐节点解析 `deployer_url`）、`/apps` 二跳转发、workspace 读取路由
都自动覆盖新节点。只有在 `lb.conf` 里显式列出跨主机的 api 后端时才需要回控制面（默认不需要，见 §5-1）。

## 5. 扩容操作

### 5-1 api 副本

```bash
# 方式一：改 .env 的 API_REPLICAS=4，然后
docker compose -f deploy/ha/docker-compose.control.yml up -d
# 方式二：临时
docker compose -f deploy/ha/docker-compose.control.yml up -d --scale api=4
# 两种方式之后都必须让 nginx 重新解析 upstream：
docker compose -f deploy/ha/docker-compose.control.yml restart lb
```

`restart lb` 不是可选项：开源 nginx 只在**加载配置时**解析 `upstream` 里的主机名（`server api:8080`
展开成当时存在的全部副本地址），新副本不 reload 就不会进轮询。要真正跟随 DNS，得改用
`resolver 127.0.0.11 valid=10s;` + 变量式 `proxy_pass`，代价是失去 `max_fails` 被动摘除与连接池——
对 SSE 长连接不划算，所以 `lb.conf` 选了显式形式（细节写在配置注释里）。

多控制面主机：把 `lb.conf` 的 upstream 改成显式列出各主机的 api（并让那些主机发布 api 端口，
且只对内网发布），或者在更前面再挂一层云 LB/CDN——那时 api 的 `TRUST_PROXY_HOPS` 要从 1 改成 2，
否则所有用户共用一个限流桶（`lb.conf` 里解释了为什么）。

### 5-2 Postgres 连接数算术（加副本/加节点前必算）

```
总连接 = API_REPLICAS × DATABASE_POOL_MAX
       + 节点数 × (WORKER_DATABASE_POOL_MAX + DEPLOYER_DATABASE_POOL_MAX)
       + 超级用户/监控余量（≥5，postgres 默认保留 3 个 superuser 连接）
必须 < POSTGRES_MAX_CONNECTIONS
```

默认值代入：api 副本 10/个，worker 10/节点，deployer 5/节点。

| 拓扑 | 计算 | 总连接 | 够用的 max_connections |
| --- | --- | --- | --- |
| 2 副本 + 3 节点 | 2×10 + 3×(10+5) | 65 | 100（postgres 默认值）刚好 |
| 2 副本 + 5 节点 | 2×10 + 5×15 | 95 | 100 已经贴边，别再加 |
| 4 副本 + 10 节点 | 4×10 + 10×15 | 190 | 200（`docker-compose.data.yml` 默认） |

超出上限的表现不是变慢而是硬失败：新连接收到 `FATAL: sorry, too many clients already`，
副本的 `/api/v1/health/ready` 转 503。三条出路，按优先级：

1. 调小 `DATABASE_POOL_MAX`（api 侧 10 → 5 通常够用，配合 `nb_pg_pool{state="waiting"}` 观察）；
2. 提高 `POSTGRES_MAX_CONNECTIONS`（每个后端是一个进程，几百个之后内存和调度开销明显）；
3. 上 pgbouncer **事务池**，把 `DATABASE_URL` 指向它。注意：平台的 `statement_timeout` 与
   `application_name` 是通过 pg 的 startup 参数下发的，事务池对会话级参数的支持有限——
   上线前必须在预发环境确认超时仍然生效；不生效就把 `DATABASE_STATEMENT_TIMEOUT_MS=0`
   并在 Postgres 侧设全局 `statement_timeout`。

### 5-3 加一台工作节点

就是 §4-4 那五步。要点：

- `NB_NODE_ID` 必须**全局唯一**。代码里的默认值是常量 `"default"`（不是容器主机名——主机名每次重建都变，
  会让 `nb_deployments.node_id` 指向一个再也不存在的节点，而协调器只修自己拥有的行，于是永远修不回来）。
  两台节点用同一个 id 的后果是**双主竞态**：两个协调器都认为那批部署行归自己，同时对同一批容器起停。
  编排用 `:?` 把它变成启动错误，而不是让它静默退化。
- `NB_NODE_ADVERTISE_HOST` 必须是**控制面主机能路由到**的地址（私网 IP 或 DNS 名），
  它会被写进 `nb_previews.worker_host`，api 的 `/preview/:id/*` 直接拨
  `http://{worker_host}:{web_port}`，中间没有代理。填 compose 服务名 = 预览全 502。
- 防火墙：把 `4100-4199`（以及 process 模式的 `4300-4399`）限制到控制面主机。
  这些端口上跑的是 LLM 生成代码的 dev server，不该对整个内网敞开。
- 同一个 Docker daemon 上**不要**跑第二个开协调器的 deployer。孤儿清理按数据库行作用域、不按 daemon，
  第二个实例会把第一个实例的容器当孤儿删掉。真要在一台机器上跑两个 deployer（例如维护期），
  第二个必须 `NB_RECONCILE_ENABLED=0`（只消费队列、不做周期/启动协调），并且换 Redis db。

### 5-4 轮换密钥

- `JWT_SECRET`：换掉即让所有会话失效。**如果设置了 `NB_ENCRYPTION_SECRET`**（api 与 worker 同值），
  `nb_providers.api_key_cipher` 用的是从它派生的密钥，所以轮换 `JWT_SECRET` 不会摧毁已存的供应商 key；
  没设置时加密密钥回落用 `JWT_SECRET`，轮换等于所有供应商 key 报废、需要在管理台重录。
  这是"两个角色分开"的全部意义，建议新集群一律设置。
- 轮换动作：所有主机同时改 `.env`，然后 `up -d`（滚动重启）。不一致的窗口里会出现
  "A 副本签发的令牌被 B 副本拒绝"，用户表现为随机掉登录。

## 6. 容量与上限

| 上限 | 由什么决定 | 默认值 | 怎么放宽 |
| --- | --- | --- | --- |
| 单节点同时在线的已发布应用数 | `NB_RUNTIME_SUBNET` 的大小（应用容器由 docker IPAM 从该网段动态取址，路由只按容器名，不按 IP） | `/24` ≈ 250 | 改 `172.30.0.0/16` ≈ 65k（compose 会重建该网络，协调器把已发布应用重建一次，数据在宿主目录不丢） |
| 单节点并发预览数 | 端口段 4100-4199，**per-host 100 个** | 100 | 加节点；改 `PREVIEW_PORT_MIN/MAX` 只会改变数量与宿主端口占用（编排里宿主发布段用的是同两个变量，不会漂移）；单节点部署可在管理台"容量与端口"调大预览段（节点显式设置 env 时以 env 为准） |
| 单节点 process 模式发布数 | 端口段 4300-4399，**per-host 100 个** | 100 | 同上；docker 模式用不到这段，可以删掉那行发布以省 100 个宿主端口（管理台"容量与端口"的发布段仅在本节点未显式设置 env 时生效） |
| 集群并发生成轮数 | 节点数 × `WORKER_CONCURRENCY`（管理台的 `settings.generation_concurrency` 运行时覆盖，且全集群生效） | 节点数 × 2 | 加节点，或调大单节点并发（受 worker 4cpu/4g 限额约束） |
| 单副本并发 SSE 流 | `MAX_SSE_CONNECTIONS`（超出返回 503） | 5000 | 调大，或加副本把在线浏览器摊开 |
| 集群总连接数 | §5-2 的算术 | — | pgbouncer |
| 单节点接受的应用数 | `NB_NODE_CAPACITY`（空 = 只受子网限制） | 空 | 填一个略小于子网容量的值，调度器按它 + `active_deployments` 做最小负载放置 |
| 宿主端口进程数 | 每个发布端口默认一个 userland-proxy 进程；两个满段 ≈ 200 个/节点 | — | 收窄端口段，或在节点上设 `/etc/docker/daemon.json` 的 `"userland-proxy": false`（iptables DNAT 仍然工作，只有回环/hairpin 访问发布端口会失效） |
| 发布制品大小 | worker 侧整包读进内存上传，deployer 侧受 `NB_BUILD_CONTEXT_MAX_BYTES` 约束 | worker 限额 4g | 提高 `WORKER_MEMORY`，或让生成应用别把 `node_modules` 打进制品 |

预览的集群语义（多节点已原生支持）：预览守护（启动收尸/空闲回收）按节点作用域（`nb_previews.node_id`，claim 时盖戳），滚动重启某一节点不会误伤其它节点的活预览；停止/客户端日志任务按 `nb:preview:{nodeId}` 定向投递到 owner 节点（worker 同时消费 intake 与本节点队列，同 deploy 队列范式）；某节点 deployer 心跳停摆超过 5 分钟后，其预览行会被其它节点的周期清扫判死（"预览所在节点离线"），用户重新发起即可在活节点上重启。

## 7. 故障域

| 故障 | 影响 | 恢复 |
| --- | --- | --- |
| 一个 api 副本挂 | 无感：nginx `max_fails=2 fail_timeout=10s` 摘除，浏览器重连被分到别的副本 | compose `restart: unless-stopped` 自动拉起；容器 healthcheck 用 `/api/v1/health/live` |
| 控制面主机整机挂 | **全站不可用**（单 LB 是当前拓扑的单点，见 §8-1）；已发布应用的容器仍在各节点上运行，但没人能访问它们 | 起第二台控制面主机（同一份 compose + `.env`），前面挂 VIP/DNS |
| 一个工作节点挂 | 该节点上的预览、正在跑的生成轮、以及**该节点上已发布的应用**不可用；其它节点不受影响；intake 队列里的活由其它节点抢走 | 节点回来后 deployer 启动即做一次 boot reconcile，按 `nb_deployments` 收敛容器；`nb_deploy_nodes.last_heartbeat_at` 过期即被判 stale |
| Postgres 挂 | 全平台停摆（登录、生成、发布、管理台）；已发布应用的**已建立连接**继续服务，但涉及平台鉴权的 `/apps` 私有访问会失败 | 数据库自身的 HA/备份，见 §8-1 |
| Redis 挂 | 所有异步链路停摆（队列、pub/sub、限流、幂等、取消标志）；api 的 `ready` 转 503，副本用 `enableOfflineQueue=false` 快速失败而不是把命令堆在内存里 | Redis 自身的 HA；恢复后队列里未消费的 job 继续（AOF everysec 最多丢 1s，而权威状态在 Postgres，协调器会按 `desired_state` 收敛） |
| 对象存储挂 | 新的跨节点发布失败（deployer 拉不到 artifact.tar）；已在运行的应用不受影响 | 存储自身 HA |
| deployer 挂（节点内） | 该节点不再接新部署、不再做漂移修复；**已运行的应用容器不受影响**（`restart: unless-stopped` 由 daemon 负责） | compose 自动重启；心跳停 → 该节点在 `nb_deploy_nodes` 里转 stale |

## 8. 尚未做到 HA 的部分（如实列出）

1. **Postgres / Redis 本身没有 HA。** `docker-compose.data.yml` 是**单实例**，而且这是刻意的：
   - Postgres 流复制无法用纯 compose 可靠表达——官方镜像在 `PGDATA` 为空时会跑 initdb，
     所以一个从空目录启动的"副本"服务会变成一个**独立的空主库**；真正的复制需要
     `pg_basebackup` 引导（或预置 PGDATA + `standby.signal` + `primary_conninfo`）、复制角色、
     `pg_hba` 放行，以及一个**外部**的提升决策者（patroni/repmgr/托管故障转移），
     `restart: unless-stopped` 不能替代它；
   - Redis Sentinel 对本平台**无效**：三个服务都用 `new Redis(REDIS_URL)` 单 URL 连接，
     而 ioredis 只能通过 `sentinels`/`name` 选项使用哨兵，URL 字符串带不了这些信息——
     哨兵选出的主库没人会去连。Redis 的 HA 必须表现为**一个稳定端点**（托管主端点，
     或 keepalived+haproxy / 云 NLB 这类 VIP 挡在副本集前面）。

   生产建议：托管 RDS/ElastiCache 一类，或复用你既有的数据库 HA 方案（接入清单与坑见 §12-1/§12-2）。
   `docker-compose.data.yml` 只是"没有托管服务时的最小可用起点"。
2. **控制面 LB 是单点。** 本编排只在一台主机上跑 nginx。要做双活：再起一台控制面主机
   （同一份 compose 与 `.env`，`API_REPLICAS` 各自独立），前面用 VIP/keepalived 或 DNS/云 LB 分流
   （云 LB 的跳数与 SSE 注意事项见 §12-3）；那时 api 的 `TRUST_PROXY_HOPS` 要改成 2。
3. **应用数据是节点本地盘，应用不能跨节点漂移。** `${NB_DATA_ROOT}/apps/{sha256(projectId)[:16]}`
   是宿主绑定目录，`nb_deployments.node_id` 把它钉在那台机器上。节点报废时，上面的应用无法自动在别处起来：
   需要人工把该目录搬到新节点（连同 workspace），并把这些行的 `node_id` 改成新节点，
   再由新节点的协调器重建容器。要做真正的漂移得换共享存储（NFS/CephFS/EBS 复制卷）——本编排不含。
4. **镜像 registry 是可选加速，不是默认。** 不配置 `NB_REGISTRY_URL` 时：发布镜像
   `nexbuild-app/{slug}:r{seq}` 只存在于构建它的那台 daemon 上，基础镜像 `nexbuild-app-runtime:1`
   由每台节点的 `app-runtime` 一次性服务各自从源码构建；节点故障后要在别处恢复某个应用，做法是在
   新节点上 **redeploy**（deployer 从对象存储重新拉制品、重建镜像），前提是应用数据目录也已搬过去
   （见 3）。配置了 `NB_REGISTRY_URL` 后，deployer 会把构建的每个镜像（基础 + release）push 到
   registry（best-effort，失败只记 warn 并写 `registryPushed=false` 进操作结果），缺镜像时先 pull
   再回落到重建——换机恢复变成一次 pull。平台镜像（api/worker/deployer/lb）不走这个机制：
   把 compose 的 `API_IMAGE`/`WORKER_IMAGE`/`DEPLOYER_IMAGE`/`LB_IMAGE` 变量改成 registry 前缀的
   名字并自行 push/pull，或在一台机器上 `docker save` 后 `ssh <node> docker load`。
   自建 registry 的编排（`docker-compose.registry.yml`）与引导步骤见 §12-4。
5. **对象存储是单点依赖**，没有本地缓存回退：拉不到 `artifact.tar` 就没有跨节点发布。
6. **没有自动的节点摘除/重调度。** 节点 stale 只是"读方能看见"（`last_heartbeat_at`），
   不会自动把它上面的应用迁走，也不会自动把新部署排除在外——放置仍按 `capacity`/`active_deployments`。
   运维动作是手工把 `nb_deploy_nodes.status` 置为 `draining`（心跳不会覆盖它）。
   节点下线期间，它上面的项目 workspace 读取（文件树/数据浏览器/导出）会 502：
   `nb_projects.node_id` 仍指向该节点，注册行还在（stale），但转发无人应答；对象存储里的
   workspace 快照要等下一轮生成在别的节点上认领时才会被拉回。

## 9. 与单机模式的关系

- `deploy/docker-compose.yml`（`name: nexbuild`）、`deploy/.env.example`、`deploy/nginx/web.conf`、
  `deploy/Dockerfile.*` **一行未改**。HA 编排复用其中的三个 Dockerfile（`Dockerfile.api` /
  `Dockerfile.worker` / `Dockerfile.deployer` / `Dockerfile.web` / `app-runtime.Dockerfile`），
  构建上下文同样是仓库根，所以两套栈在同一台机器上构建时**共享 BuildKit 缓存层**。
- `lb` 服务用 `Dockerfile.web` 构建（一份 npm ci + vite 构建），但把镜像里的
  `deploy/nginx/web.conf` 用 bind mount 覆盖成 `deploy/ha/nginx/lb.conf`：
  web.conf 写死了 `proxy_pass http://api:8080`（单后端），表达不了副本集、XFF 跳数与 `/metrics` 拒绝。
  这样就不需要第二个 Dockerfile，`nginx -t` 仍在启动时执行。
- **不要在同一台主机上同时跑两套栈**：
  - 网络名冲突：单机栈与节点栈都要一个叫 `nexbuild_runtime` 的网络（冻结契约常量）；
  - 数据目录冲突：单机栈用 `deploy/data/**`，HA 用 `${NB_DATA_ROOT}`（默认 `/var/lib/nexbuild`）；
    把 `NB_DATA_ROOT` 指向 `deploy/data` 会让两个 postgres 打开同一份 PGDATA。
  确实要同机共存：给 HA 栈换一个 `NB_DATA_ROOT`、换 `NB_*_SUBNET`，并把
  `PLATFORM_RUNTIME_NETWORK` 改成别的名字（节点 compose 与 deployer 用的是同一个变量，不会漂移）；
  宿主端口（`LB_HTTP_PORT`/`NB_DEPLOYER_HOST_PORT`/预览端口段）也要错开。
- `deploy/ha/.env` 与 `deploy/.env` 是两个独立文件。`scripts/setup-deploy-env.mjs` 只认
  `deploy/.env`，所以在 HA 节点上用 `--dry-run` 看网段冲突报告（socket gid 由 deployer 容器
  自动探测，无需配置），再按需手抄进 `deploy/ha/.env`（该脚本未做任何修改）。

## 10. 可观测性

### 10-1 指标（`GET /metrics`，Prometheus 文本格式 0.0.4）

api 在**根路径**提供 `/metrics`，无鉴权——它假设只有内部控制网能到达。因此：
`lb.conf` 在公网 vhost 上对它 `return 404`，抓取走控制面主机的回环口 `127.0.0.1:9090/metrics`
（`lb` 的第二个 server 块，compose 只把它发布到 127.0.0.1）。
**注意**该回环口经 upstream 轮询，一次抓取只反映**某一个**副本；正式监控要给每个副本单独建 target
（docker 服务发现，或给每个副本发布各自的回环端口），回环口只用于人工抽查。

| 指标 | 类型 | 标签 | 含义 |
| --- | --- | --- | --- |
| `nb_build_info` | gauge（恒为 1） | `version`, `runtime_mode` | 本副本的契约版本与运行时模式；**各副本值不一致 = 滚动发布没做完** |
| `nb_http_requests_total` | counter | `method`, `route`, `status` | 已完成的 HTTP 响应数。`route` 是 Fastify 注册的**路由模板**（不是原始 URL），否则每个项目 id 都会生成一条时间序列并把抓取端撑爆 |
| `nb_http_request_duration_seconds` | histogram | `route` | 响应时延，桶 = 5ms/10/25/50/100/250/500ms/1s/2.5/5/10/30s；`onResponse` 里采样，覆盖整个请求（含 SSE 流时长） |
| `nb_rate_limited_total` | counter | `scope`=`login`\|`api` | 被限流预算拒绝的请求数；突增通常意味着 `TRUST_PROXY_HOPS` 配错（所有人共用一个 IP 桶）或真被刷 |
| `nb_sse_connections` | gauge | — | 本副本在流的 SSE 连接数，对照 `MAX_SSE_CONNECTIONS` |
| `nb_pg_pool` | gauge | `state`=`total`\|`available`\|`waiting` | 本副本 pg 池饱和度（10s 采样）。`waiting > 0` 持续出现 = 池不够或语句太慢 |
| `nb_queue_depth` | gauge | `queue` | BullMQ waiting+delayed（副本本地视角）。`queue="deploy"` 长期堆积 = 没有节点在消费 intake 队列 |
| `nb_process_uptime_seconds` | gauge | — | 副本启动至今秒数；**归零即崩溃重启** |
| `nb_process_resident_memory_bytes` | gauge | — | 副本 RSS，对照 compose 的内存限额 |

建议的告警（阈值按你的规模调）：

```promql
nb_pg_pool{state="waiting"} > 0                                   # 持续 5m：连接池饱和
rate(nb_rate_limited_total[5m]) > 1                               # 限流命中异常
nb_sse_connections > 0.8 * MAX_SSE_CONNECTIONS                    # 接近流上限
nb_queue_depth{queue=~"deploy.*"} > 20                            # 部署命令积压
nb_process_uptime_seconds < 300                                   # 崩溃循环
count(count by (version) (nb_build_info)) > 1                     # 版本不一致（发布没收敛）
```

节点存活**不是指标**：查 `nb_deploy_nodes`（`last_heartbeat_at` 超过 3 个 `NB_NODE_HEARTBEAT_MS`
即视为 stale，`status='draining'` 表示运维主动摘流）。

### 10-2 健康探针

| 对象 | 探针 | 用途 |
| --- | --- | --- |
| api | `GET /api/v1/health/live`（也挂在根 `/health/live`） | 容器 healthcheck / 重启策略。**只用存活探针**：用 ready 当 healthcheck 会在数据库抖一下时把所有副本一起重启，把局部故障放大成全站故障 |
| api | `GET /api/v1/health/ready`（检查 pg + redis，不可用返回 503） | 给负载均衡/编排器的就绪信号。`lb.conf` 在边缘对它 `return 404`，因为响应体带原始驱动错误串（内网主机名/端口）；在内网抓它 |
| worker | 存在 `/tmp/nb-worker-alive`（每 ~30s touch） | 容器 healthcheck |
| deployer | 存在 `/tmp/nb-deployer-alive`（每 30s touch）；docker.sock 不可达时启动即失败 | 容器 healthcheck |
| lb | `wget --spider http://127.0.0.1/` | 容器 healthcheck |
| postgres / redis | `pg_isready` / `redis-cli -a … ping` | 数据层 healthcheck |

### 10-3 数据库侧归因

三个服务在 `pg_stat_activity` 里用不同的 `application_name`（`platform-server` / `platform-worker` /
`platform-deployer`），所以连接耗尽时能直接定位是谁吃的：

```sql
select application_name, state, count(*) from pg_stat_activity group by 1,2 order by 3 desc;
```

### 10-4 日志

所有服务 json-file、20MB × 3（与单机栈一致）。副本多了之后 `docker compose logs` 会交错，
按容器过滤：`docker compose -f deploy/ha/docker-compose.control.yml logs -f api`。
api 的请求 id 支持链路透传：`lb.conf` 注入 `X-Request-Id: $request_id`，api 的 `genReqId`
优先采用入站 id（Fastify 默认的 `req-N` 计数器在副本间会撞号），因此一个请求可以从 nginx 日志
一路跟到副本日志。

## 11. 排障速查

| 现象 | 先看什么 |
| --- | --- |
| `lb` 起不来：`host not found in upstream "api"` | api 容器不存在。用整体 `up -d`（`depends_on` 保证顺序），别绕过 compose 单独起 lb |
| 扩容后新副本收不到流量 | 忘了 `restart lb`（nginx 只在加载配置时解析 upstream） |
| 所有用户共用一个限流桶 / 限流误伤 | `TRUST_PROXY_HOPS` 与实际代理层数不符（本栈 1 层 nginx = 1；前面还有云 LB = 2） |
| 预览 502 | `nb_previews.worker_host` 是否是控制面能路由到的地址（`NB_NODE_ADVERTISE_HOST`），以及该节点 4100-4199 是否已发布且防火墙放行控制面 |
| 跨节点发布失败 | 对象存储是否配置（`NB_OBJECT_STORE_ENDPOINT`/`BUCKET`）——发布制品的跨节点交接完全靠它 |
| `/apps` 502/503 | 二跳转发链路：目标节点是否在 `nb_deploy_nodes` 在册（503=无注册行）、`NB_NODE_API_URL` 是否控制面可达、节点 api 与同机 deployer 的 `NB_NODE_ID` 是否一致（不一致会转发成环） |
| deployer 启动即 EACCES、healthcheck 常红 | socket 未挂载，或用非 root 用户/`NB_DEPLOYER_DROP_PRIVS=0` 启动且未 `group_add` socket 组——deployer 默认 root 启动会自动加入 socket 组（见 deploy/README.md §9） |
| `nb_deploy_nodes` 里没有新节点 | `NB_NODE_ID` 未生效（`.env` 没被读到）；或 deployer 连不上共享 Postgres |
| 两个节点的容器互相被删 | 两台节点用了同一个 `NB_NODE_ID`（双主竞态：两个协调器各自"修"对方按别的 node_id 登记的行）。同一 daemon 上多实例已由 Redis 租约 `nb:reconcile:leader:{nodeId}` 仲裁，不再互删 |
| `FATAL: sorry, too many clients already` | §5-2 的连接数算术；先调小 `DATABASE_POOL_MAX` |
| 生成任务莫名消失、队列 key 不见了 | Redis 的淘汰策略不是 `noeviction`（`docker-compose.data.yml` 已固定，别用外部实例的默认 `allkeys-lru`） |
| `Pool overlaps with other one on this address space` | `NB_CONTROL_SUBNET`/`NB_NODE_SUBNET`/`NB_DATA_SUBNET`/`NB_REGISTRY_SUBNET`/`NB_RUNTIME_SUBNET` 与本机已有网络撞了；docker 默认地址池覆盖 172.17.0.0/16..172.31.255.0/24 |
| 镜像构建 `error from sender: permission denied` | 数据目录进了构建上下文。`NB_DATA_ROOT` 必须在仓库之外（`deploy/data` 已被 .dockerignore 覆盖，新路径没有） |
| 管理台资源/日志/数据页签 401 | api 与目标节点 deployer 的 `NB_INTERNAL_TOKEN` 不一致（api 侧现在会发 `x-nb-internal-token`，令牌须全集群同值，或都留空） |
| 管理台那三个页签"上游不可用" | 按 `node_id` 解析出的 `deployer_url`（`NB_NODE_DEPLOYER_URL`）不可达：默认 `NB_DEPLOYER_BIND_IP=127.0.0.1` 只在节点本机可达，跨机要绑私网 IP + 防火墙放行控制面 |
| 代码浏览/导出/数据页签对某些项目报错或为空 | 工作区读取按 `nb_projects.node_id` 转发（§3-4）：502/503 = 该节点的 api（`NB_NODE_API_URL`）不可达或未注册；"为空"且项目从未生成过 = 正常（还没有工作区）；控制面与节点都要用同一份 JWT_SECRET |
| 配了 registry 但镜像没进去 / 换机恢复仍走重建 | deployer 日志里的 `registry push failed` / `registry pull failed` warn（常见：凭据错误、registry 不可达、镜像当初就没 push 成功过）；push 结果也记录在部署操作的 `registryPushed` 字段里 |
| api 副本反复重启、日志停在 pg/redis 连接错误 | 外部数据层不可达或 `DATABASE_URL`/`REDIS_URL` 写错（密码未 URL 编码是最常见的原因）；容器 healthcheck 用的是存活探针，重启来自进程自身 exit 1 |

## 12. 托管数据层、云 LB 与镜像 registry（生产推荐形态）

§8 里"尚未做到 HA"的三项（数据层、入口、镜像分发）在云上或已有基础设施的环境里都不需要自建——
平台代码对此零改动：`DATABASE_URL`/`REDIS_URL` 本来就是单端点设计，`NB_REGISTRY_*` 上一版已接好。
这一节是接入清单与每项的坑。自建机房没有托管服务时，§8 各项的"如实局限"仍然成立。

### 12-1 托管 Postgres（RDS / Aurora / Cloud SQL / 阿里云 RDS…）

把 `DATABASE_URL` 指向托管端点即可，其余不动。平台侧事实（决定托管规格怎么选）：

- **不需要 superuser、不需要任何扩展**。建库 + 一个普通账号即可；迁移在应用启动时跑
  （`pg_advisory_lock` 串行化，N 个副本同时首启安全）。
- **连接数先算再买**（§5-2 的公式）：`API_REPLICAS × DATABASE_POOL_MAX + 节点数 ×
  (WORKER_DATABASE_POOL_MAX + DEPLOYER_DATABASE_POOL_MAX) + ≥5 余量`。托管实例的
  `max_connections` 由规格决定且普遍不大（小规格 RDS 只有几十）；不够时不要调小池到不可用，
  在托管前面加事务池代理（RDS Proxy / 自建 pgbouncer），`DATABASE_URL` 指代理端点。
- `statement_timeout` 是平台**会话级**设置的（api 30s / worker、deployer 60s，环境变量可调），
  托管参数组不需要也不应该再设全局值。
- 强制 TLS：托管端开启"仅 TLS"，`DATABASE_URL` 加 `?sslmode=require`（node-postgres 原生支持）。
- 备份/PITR 用托管自带能力，替代 `data.yml` 注释里"cron pg_dump 到 pgbackup"的自建方案。
- 多可用区主备的托管实例故障转移对平台透明：连接串不变，pg 池断线重连，进行中的事务失败重试
  （写路径全部带幂等键或乐观并发版本号）。

### 12-2 托管 Redis（ElastiCache / MemoryStore / 阿里云 Redis…）

把 `REDIS_URL` 指向托管**主端点/代理端点**：`redis://:<password>@<host>:6379/0`。

- **必须改的一个参数：`maxmemory-policy = noeviction`。** 这是 BullMQ 的硬要求，而
  ElastiCache/阿里云 Redis 的参数组默认是 `volatile-lru`——不改的话队列 key 会在内存压力下被
  静默淘汰，症状是"某个生成/发布永远没完成且日志里没有错误"（§11 有对应排障行）。
- **Sentinel 端点不适用**：三个服务都只认单一 URL（ioredis 的哨兵模式要走 `sentinels`/`name`
  选项，URL 字符串表达不了）。选托管的多可用区主备/集群代理端点，故障转移对平台透明。
- 容量很小：队列是提示（真相在 Postgres）、限流/幂等/取消标志都是短 TTL 小 key、pub/sub 不落盘。
  1-2 GB 档足够大集群用。
- `notify-keyspace-events` 不需要配置：BullMQ 用阻塞命令轮询，不依赖 keyspace 通知。

### 12-3 云 LB / DNS 分流（控制面双活，替代 §8-2 的单 LB）

两台控制面主机（同一份 compose 与 `.env`，`API_REPLICAS` 各自独立），前面挂云 LB 或 DNS 轮询：

- **`TRUST_PROXY_HOPS` 数对跳数**：云 LB 是 L4 直通（NLB/CLB TCP 监听）= 不新增 XFF 跳，保持 1；
  云 LB 是 L7（ALB/HTTP 监听）= 它自己追加一跳 XFF，api 要改 2。数错的后果是所有用户共用一个
  限流桶，或者伪造 XFF 能绕过限流（§11 有排障行）。
- **SSE 长连接**：优先 L4 监听（对空闲超时不敏感）；L7 监听必须把 idle timeout 从默认
  （AWS ALB 60s）调大到小时级，否则流式回复每分钟被掐断一次（浏览器会自动重连并从 Postgres
  重放事件，表现为"偶发卡顿+重复请求"而不是丢数据）。
- **健康检查用 `/api/v1/health/live`，不要用 `ready`**：ready 在 PG/Redis 抖动时答 503，
  云 LB 会把全部后端一起摘除，把数据层抖动放大成全站 502（control.yml 的 healthcheck 注释同此理）。
- `PUBLIC_BASE_URL` 改成云 LB 的地址；`lb.conf` 的 `/metrics` 拒绝仍然有效（抓取走各主机回环 :9090）。

### 12-4 私有镜像 registry

已有 Harbor/ACR/ECR/GitLab registry：跳过 compose，把每台主机 `.env` 的
`NB_REGISTRY_URL`/`NB_REGISTRY_USERNAME`/`NB_REGISTRY_PASSWORD` 指过去即可（deployer 侧行为见 §8-4：
构建后 best-effort push、缺镜像先 pull 再回落重建）。注意云仓库通常要求 HTTPS——它们的证书是
公信的，daemon 无需任何 `insecure-registries` 配置。

自建（一台所有节点可达的主机）：

```bash
# 1) bcrypt htpasswd（registry:2 只认 bcrypt；文件在 .gitignore 里，别提交）
mkdir -p deploy/ha/registry-auth
docker run --rm --entrypoint htpasswd httpd:2.4 -Bbn <user> <password> > deploy/ha/registry-auth/htpasswd
# 2) 每台会 push/pull 的主机：/etc/docker/daemon.json 加 {"insecure-registries": ["<host>:5000"]}
#    后重启 docker（HTTP 模式必需；配了公信 TLS 证书则跳过）
# 3) 起服务（.env 里 NB_REGISTRY_BIND_IP 绑私网网卡 + 防火墙只放行平台主机）
docker compose -f deploy/ha/docker-compose.registry.yml --env-file deploy/ha/.env up -d
```

平台镜像（api/worker/deployer/lb）也走 registry 分发时：在一台机器构建并推送
（`docker tag nexbuild-ha-api:1 <registry>/nexbuild-ha-api:1 && docker push …`），其余主机把
`API_IMAGE`/`WORKER_IMAGE`/`DEPLOYER_IMAGE`/`LB_IMAGE` 设为 registry 前缀的名字——compose 对
本地不存在的 image 自动 pull，那些主机就不再需要仓库源码与出站 HTTPS（注意别再用 `up --build`，
`--build` 永远走本地构建；节点栈的 `permissions`/`app-runtime` 一次性服务不受影响）。
磁盘回收：镜像 blob 只增不减，定期跑 compose 文件头注释里的 garbage-collect 命令。
