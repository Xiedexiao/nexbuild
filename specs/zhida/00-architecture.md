# NexBuild 平台架构（v1 基线）

> 状态：基线（所有工作流以此为准）
> 参考：/home/xiedexiao/code/smart-build（管理台与平台功能参考）、飞书妙搭（产品形态）
> 引擎：本仓库 pi（packages/coding-agent 等），生成能力以 pi 为准
> 技术栈：全 TypeScript（Node >= 22.19，ESM，npm workspaces），PostgreSQL，Redis，Docker Compose

## 1. 产品定义

NexBuild 是"自然语言 → 可预览 → 可发布"的 AI 应用生成平台（妙搭形态）：

- 用户登录后用自然语言创建项目（应用），pi 引擎在项目 workspace 内生成/修改代码；
- 生成过程以事件时间线实时展示（消息增量、工具动作、文件变化、交互提问）；
- 生成应用可即时预览（Vite dev server，iframe），可多轮对话修改；
- 用户可"发布"应用：冻结源码 → 构建 → 产出静态制品 → 通过 `/apps/{slug}` 对外服务，支持版本与回滚；
- 管理台（admin 角色）管理用户、模型/供应商、模板与提示词、平台设置、配额、发布与审计；**管理台配置即时生效**（worker 每个 turn 从 DB 重读配置）。

相对 smart-build 的明确简化（v1 不做，文档留痕）：
- 不做蓝图 IR/澄清槽位/确定性编译器 —— 生成直接由 pi 会话驱动（模板=系统提示词+脚手架说明）；
- 发布不构建每应用 Docker 镜像 —— 发布=构建静态制品+Node 服务端产物，由平台 `/apps` 路由服务；镜像化发布留 v2；
- 沙箱边界=worker 容器（S0 级）+ pi 扩展内命令/路径守卫；bubblewrap 级隔离留 v2；
- 单租户；无组织同步/计费/连接器。

## 2. 服务拓扑（deploy/docker-compose.yml）

```
browser ──> web(nginx :3100->80)
              ├─ /            SPA 静态（platform-web dist）
              ├─ /api/*       → api:8080 (Fastify, SSE 关闭 buffering)
              ├─ /preview/*   → api:8080 → worker:4100-4199 (vite/node dev, 含 WS 升级)
              └─ /apps/*      → api:8080 (发布制品静态服务)
            api (platform-server)          worker (platform-worker)
              ├─ Postgres (drizzle)          ├─ BullMQ consumer（generation/publish 队列）
              ├─ Redis (ioredis)             ├─ 每会话 spawn `pi --mode rpc`（RpcClient）
              ├─ BullMQ producer             ├─ 事件归一化 → conversation_events + Redis pub/sub
              ├─ SSE 事件流（seq 重放）        ├─ preview manager（vite dev + node 子进程）
              └─ 管理/项目/发布 REST           └─ publish pipeline（构建→releases 卷→激活）
            postgres:16-alpine   redis:7-alpine
volumes: pgdata, redisdata, workspaces(/data/workspaces), releases(/data/releases)
```

- api 与 worker 共享 workspaces/releases 卷（api 只读代码树/发布制品，worker 读写）。
- worker 容器是生成代码的沙箱边界：完整 node 工具链 + git + ripgrep；不挂 docker socket。
- 宿主仅暴露 web :3100（与 postgres 127.0.0.1:5433 调试口）。

### 2.1 双部署模式（单机 / 多机高可用）

上面 §2 的拓扑是**单机模式**，由 `deploy/docker-compose.yml` 交付，保持原样不变。
多机高可用是**同一套镜像 + 同一套代码**，只换编排与配置，入口在 `deploy/ha/`（详见 `deploy/ha/README.md`）：

```
                    ┌── 控制面主机（deploy/ha/docker-compose.control.yml）──┐
浏览器 ──> lb(nginx) ─┤  api × N（无状态副本，NB_NODE_ID=control）            │
                    └───────────────┬──────────────────────────────────────┘
                                    │ 外部共享服务
              Postgres（主从/托管） · Redis（VIP/托管） · 对象存储（S3 兼容）
                                    │
        ┌── 工作节点 A（docker-compose.node.yml）──┐   ┌── 工作节点 B ──┐
        │ api(NB_NODE_ID=A, 接本机 runtime 网)      │   │ api(NB_NODE_ID=B)│
        │ worker + deployer + nb-app-* 容器         │   │ worker + deployer│
        └──────────────────────────────────────────┘   └──────────────────┘
```

多机成立的五个机制（都已在代码里）：

1. **api 无状态**：JWT 无会话；限流/幂等/取消标志在 Redis；SSE 事件走 Redis pub/sub 且事件体一律回源 Postgres，因此**不需要 sticky session**，`deploy.replicas: N` 直接可用。pub/sub 是每副本**一条共享连接**按 channel 引用计数多路复用（不是一条流一条连接）。
2. **跨节点 `/apps` 二跳转发**：容器名只在创建它的那台主机的 `nexbuild_runtime` 网上可解析，所以 api 比较 `nb_deployments.node_id` 与自己的 `NB_NODE_ID`：相等 → 本地拨容器名；不等 → 按 `nb_deploy_nodes.api_url` 转发原始路径。**节点上的 api 与同节点 deployer 共用同一个 NB_NODE_ID，这个相等关系就是防环机制**。
3. **workspace 对象存储快照**：一轮生成结束后打包上传（排除 `node_modules`/`.git`/包缓存，**排除 `.pi-agent`**——里面的 models.json 内嵌解密后的 provider api key，且每轮都从 DB 重新物化；保留 `.sessions` 供 pi 续接会话），下一轮落到没见过该项目的节点时先拉回来。上传失败只记 warn，绝不让这一轮生成失败。
4. **workspace 读取按节点路由**：worker 认领一轮生成时把本机 `NB_NODE_ID` 写进 `nb_projects.node_id`，标记"这个项目的工作区现在在哪台机器的磁盘上"。控制面 api 收到工作区读取请求（文件树 `GET /projects/:id/files`、数据浏览器 `data/files|file|sqlite|sqlite/rows`、导出 `export|export/download`）时，若 `node_id` 指向别的节点，就把原始请求转发到那个节点的 api（它挂着本机 workspaces 只读卷、跑同一套路由代码，`NB_NODE_ID` 相等即本地，天然防环）。转发保留 Authorization 头（同一集群同一 JWT secret，同一用户的同一请求）；审计日志在真正执行读取的叶子节点写，转发前不写，保证一次请求只有一条审计。`node_id` 为 NULL（从未生成过的草稿）时 api 回落到自己的 `WORKSPACES_DIR`，即单机行为完全不变。导出下载流经控制面副本回传给浏览器（节点 api 不公开暴露）。
5. **deployer 每节点一个 + 协调器 leader 选举**：跨节点靠 `UPDATE nb_deployments SET node_id=... WHERE node_id IS NULL` 的原子 claim；同一 daemon 上多实例靠 Redis 租约 `nb:reconcile:leader:{nodeId}`（续期校验持有者，分区实例抢不走）选举，因此 `NB_RECONCILE_ENABLED=0` 不再是"不设就互删容器"的救命开关。

**尚未做到 HA 的部分**（`deploy/ha/README.md` §8 有完整清单）：Postgres/Redis 需要外部 HA 方案（官方镜像无法用纯 compose 表达流复制与哨兵，且三个服务都只用单一 `REDIS_URL` 连接，哨兵选出的主库没人会连，Redis 的 HA 必须表现为一个稳定端点）——生产推荐托管服务，接入清单与坑（Redis 必须 `noeviction`、云 LB 的 SSE 空闲超时与 XFF 跳数、健康检查用 live 不用 ready）在 `deploy/ha/README.md` §12；应用数据目录是节点本地盘且被 `node_id` 所有权固化，应用无法跨节点漂移；镜像 registry 是**可选**加速（`NB_REGISTRY_URL`：deployer 构建后 best-effort push、缺镜像先 pull 再回落重建；自建编排 `deploy/ha/docker-compose.registry.yml`），不配置时 release 镜像只存在于构建它的 daemon 本地，节点故障后需凭对象存储里的制品在别处 redeploy 重建。

## 3. 代码布局与所有权（5 并发工作流）

| 工作流 | 目录（独占所有权） | 内容 |
| --- | --- | --- |
| WS1 部署 | deploy/**, .dockerignore, scripts/dev-*.sh, README 部署章节 | compose/Dockerfile/nginx/.env/种子与本机一键启动 |
| WS2 服务端 | packages/platform-server/src/** | Fastify：auth、projects、conversations、SSE、admin、releases、preview 代理、/apps 静态 |
| WS3 引擎 | packages/platform-worker/src/** | 队列消费、RpcClient 驱动、事件归一化、workspace/preview/publish |
| WS4 用户前端 | packages/platform-web/src/{main.tsx,app/**,features/user/**,api/**} | 登录/注册、首页、生成工作台、预览、代码、发布 |
| WS5 管理台 | packages/platform-web/src/features/admin/** | 概览、用户、模型、模板、设置、发布管理、审计、用量 |

共享契约（**冻结区**，改动需协调，由架构负责人维护）：
- packages/platform-shared/src/schema.ts —— Postgres 表（drizzle）
- packages/platform-shared/src/events.ts —— SSE 事件词汇与 payload 类型
- packages/platform-shared/src/api.ts —— REST DTO + zod
- packages/platform-shared/src/constants.ts —— 队列名、Redis key、路径约定
- packages/platform-web/src/app/shell.tsx —— 路由壳（WS4/WS5 挂载点）

WS4/WS5 同包不同目录：路由由 shell.tsx 固定（/admin/* → AdminApp 懒加载，WS5 只导出 `AdminApp`；其余 → UserApp，WS4）。

## 4. 数据模型（Postgres，drizzle，前缀 nb_）

核心表（字段以 platform-shared/src/schema.ts 为准）：

- nb_users：id(uuid), username(unique), password_hash(scrypt), display_name, role(admin|user), status(active|disabled), created_at, updated_at
- nb_projects：id, owner_id, name, slug(unique), description, template_key, status(draft|generating|preview_ready|published|failed|archived), active_release_id, created_at, updated_at
- nb_conversations：id, project_id, title, status(idle|queued|running|waiting_user|failed|cancelled), active_model_id, pending_model_id, latest_sequence(int), engine_session_ref, created_at, updated_at
- nb_messages：id, conversation_id, sequence, role(user|assistant|system), content(text), turn_id, created_by, created_at
- nb_events：id(bigserial), conversation_id, sequence(每会话单调), turn_id, type, payload(jsonb), created_at；unique(conversation_id, sequence) —— 时间线/SSE 重放唯一事实源
- nb_turns：id, conversation_id, turn_index, state(queued|running|waiting_user|completed|failed|cancelled), model_ref(jsonb 快照), engine_session_ref, usage(jsonb), error, started_at, finished_at
- nb_interactions：id, conversation_id, turn_id, sequence, kind(select|confirm|input), prompt(jsonb), state(pending|answered|expired|auto_resolved), answer(jsonb), answered_by, answered_at, created_at
- nb_providers：id, name, api(openai-completions|anthropic-messages), base_url, api_key(加密存), enabled, created_at, updated_at —— 管理台配置
- nb_models：id, provider_id, model_id, display_name, context_window, params(jsonb), enabled, is_default, created_at —— 管理台配置
- nb_templates：id, key(unique), name, description, category, system_prompt(text), scaffold_prompt(text), enabled, version, created_at, updated_at —— 管理台配置
- nb_settings：key(pk), value(jsonb), updated_by, updated_at —— 平台设置（注册开关/并发/配额/公共 URL/用户选模型开关）
- nb_releases：id, project_id, release_seq(int), version, state(building|active|failed|superseded|offline), notes, source_digest, artifact_path, build_log, created_by, created_at, published_at
- nb_previews：id, project_id, conversation_id, state(starting|ready|stopped|failed), worker_host, web_port, api_port, last_heartbeat_at, created_at
- nb_token_usage：id, turn_id, user_id, model_ref, input_tokens, output_tokens, cost_estimate, created_at
- nb_audit：id, actor_id, action, resource_type, resource_id, payload(jsonb), created_at

约定：所有 id 为 uuid v7（时间有序，自实现或 crypto.randomUUID）；金额/token 为 int；时间戳 timestamptz。

## 5. API（Fastify，前缀 /api/v1）

鉴权：Bearer JWT（jose，HS256，JWT_SECRET），access token 12h；`/auth/*` 与 `/public/*` 之外都要鉴权；admin 路由要求 role=admin 且 status=active（每请求查库）。所有变更命令接受幂等键 `Idempotency-Key`（Redis SETNX 24h）。

```
POST /auth/register            （settings.registration_enabled 控制）
POST /auth/login               → {access_token, user}
GET  /auth/me
GET  /public/config            无鉴权：{registrationEnabled, platformName}（登录页用）
GET  /models                   启用模型列表（选择器用；settings.user_model_selection_enabled=false 时只回默认）

GET    /projects               我的项目列表（admin 可 ?all=1）
POST   /projects               {name?, prompt, template_key?} → 创建项目+会话+首轮消息入队
GET    /projects/:id
PATCH  /projects/:id           重命名等
DELETE /projects/:id           归档（软删）
GET    /projects/:id/files     workspace 文件树（?path= 读文件内容）

GET  /conversations/:id
POST /conversations/:id/messages      {content} → 入队 generation turn（配额检查）
POST /conversations/:id/select-model  {model_id} → active/pending 语义（运行中=下一轮生效）
GET  /conversations/:id/events?after= SSE：先重放 nb_events(seq>after)，再订阅 Redis pub/sub；15s 心跳注释；Last-Event-ID=seq
POST /turns/:id/cancel                desired_state=cancelled，worker 安全点 abort
POST /interactions/:id/respond        {answer} 幂等

POST /projects/:id/preview            启动/恢复预览 → {preview_id, url:/preview/{id}/}
GET  /previews/:id
POST /previews/:id/heartbeat
POST /previews/:id/stop
（/preview/:id/* 由 api 反代 worker web_port，含 WS；见 §7）

POST /projects/:id/releases           {version?, notes} → 入队 publish；返回 release
GET  /projects/:id/releases
GET  /releases/:id
POST /releases/:id/rollback           切换 active_release
POST /releases/:id/offline
（/apps/:slug/* 服务 active release 制品；见 §8）

GET  /admin/overview                  计数聚合（用户/项目/运行中/队列深度/预览/发布）
GET  /admin/users | POST /admin/users | POST /admin/users/:id/enable|disable | PUT /admin/users/:id（角色/重置密码）
GET|POST /admin/providers | PUT|DELETE /admin/providers/:id | POST /admin/providers/:id/test
GET|POST /admin/models | PUT|DELETE /admin/models/:id | POST /admin/models/:id/test | POST /admin/models/:id/set-default
GET|POST /admin/templates | PUT|DELETE /admin/templates/:id
GET|PUT  /admin/settings              （kv，白名单键）
GET  /admin/releases                  全平台发布列表
GET  /admin/audits?actor_id=&action=&resource_type=
GET  /admin/token-usage?bucket=&user_id=
```

错误体：`{error:{code,message,details?,retryable}}`；稳定 code（AUTH_REQUIRED/FORBIDDEN/NOT_FOUND/QUOTA_EXCEEDED/CONFLICT/VALIDATION/UPSTREAM）。

## 6. 事件词汇（nb_events.type，SSE 同）

对齐 smart-build 归一化词汇（前端时间线可复用其投影思路）：

```
conversation.created / conversation.renamed / message.created
turn.queued / turn.started / turn.completed / turn.failed / turn.cancelled
run.state.changed        {state: queued|starting|running|waiting_user|preview_ready|succeeded|failed|cancelled}
agent.phase.changed      {phase, detail?}
agent.message.delta      {message_id, delta}          （assistant 文本增量）
agent.message.completed  {message_id, content, usage?}
agent.reasoning.delta    {message_id, delta}
agent.tool.started       {tool_call_id, tool, args_summary, path?}
agent.tool.completed     {tool_call_id, tool, ok, result_summary, duration_ms}
agent.file.changed       {path, change: created|modified|deleted}
agent.progress.updated   {step, message}
interaction.requested    {interaction_id, kind, prompt}
interaction.responded    {interaction_id, answer}
model.change.requested / model.change.effective {model_ref}
preview.ready            {preview_id, url}
release.started / release.progress / release.succeeded / release.failed {release_id, step?}
stream.error             {code, message}
```

规则：worker 写入 nb_events 必须在事务内取 `conversation.latest_sequence+1`（或 `INSERT ... SELECT max(seq)+1`），发布后再 PUBLISH 到 `nb:conv:{id}`；api SSE 先查库重放再订阅，天然去重按 sequence。payload 不含密钥/连接串；工具输出仅摘要（截断 512 字符），完整 transcript 留在 workspace/.sessions JSONL。

## 7. 生成与预览管线（WS3）

1. `POST /projects/:id`（或 messages）→ api 写 user message + turn(state=queued) + 事件 → BullMQ `nb:generation` {conversation_id, turn_id}。
2. worker 消费（并发=settings.generation_concurrency，默认 2）：
   a. 读 DB 配置快照：默认/所选 model → provider → **物化** `<workspace>/.pi-agent/models.json + auth.json`（OpenAI 兼容 base_url+key / anthropic）；模板 system_prompt+scaffold_prompt 拼接生成指令；settings 配额已在上游校验。
   b. workspace：`/data/workspaces/{sha256(project_id).slice(0,24)}/`（首次从模板脚手架初始化：Vite React + Node API 双目录或单页静态，按模板定义）。
   c. spawn：`RpcClient({cliPath: packages/coding-agent/dist/bundle/cli.js, cwd: workspace, args:["--mode","rpc","--session-dir",<ws>/.sessions], env})`；注入平台扩展 `-e platform-ext.ts`（tool_call 守卫：禁出 workspace 写、禁敏感命令；ask_user 工具→extension_ui_request）。
   d. 首轮 prompt=模板 scaffold + 用户需求；续轮 prompt=用户消息（会话续接：switch_session 上次的 session file）。
   e. 事件映射：message_update(text_delta)→agent.message.delta；tool_execution_start/end→agent.tool.*；文件工具完成→diff 出 agent.file.changed；extension_ui_request→nb_interactions+interaction.requested（技术权限类自动批准并记 auto_resolved）；turn_end/agent_settled→turn.completed+run.state.changed。
   f. 取消：Redis `nb:cancel:{turn_id}` 标志 + RpcClient.abort()；进程崩溃：turn=failed+事件；恢复：session JSONL 在 workspace 内，重开即续（get_entries since 游标补账）。
3. 预览：`POST /projects/:id/preview` → api 入队 `nb:preview` → worker 在 4100-4199 取空闲端口起 `vite --port N --host 0.0.0.0`（前端目录，base=/preview/{id}/）与生成的 node 后端（如有，健康检查后记录 api_port）→ 写 nb_previews + preview.ready。空闲 30 分钟无心跳自动 stop。

**实现补充（2026-09-15 集成期定案）**：
- 生成任务丢失自愈：worker 每 60s 周期扫描（并有启动即扫一次）——(a) `running/waiting_user` 但 redis 租约丢失；(b) `queued` 且创建超过 90s 且队列中无对应 BullMQ job（ghost consumer/队列丢失场景）。命中者按 `nb:turnrecover` 预算（≤2）重投 `attempt+1`，超预算置 failed + `turn.failed{code:ORPHAN_RECOVERY}`。多副本安全：`nb:turnsweep:{turnId}` NX 锁 + `jobId=recovery-{turnId}-{attempt}` 去重。
- 预览卡死处理：`state=starting` 且 `coalesce(last_heartbeat_at, created_at)` 超过 20 分钟 → 置 failed + `preview.stopped{reason}`，**不自动重投**（预览由用户发起；v1 记 decided：如需自动重投需给 PreviewJob 增加 attempt，属 v2）。
4. api `/preview/:previewId/*` 反代 `http://worker:{web_port}/`（@fastify/http-proxy，websocket:true）；`/api` 子路径若有则转 api_port。

## 8. 发布管线（WS3）与 /apps 服务（WS2）

1. `POST /projects/:id/releases` → turn 不可运行中 → 入队 `nb:publish` {release_id}。
2. worker：冻结源码（tar+sha256 → source_digest）→ 若存在 package.json build 脚本则 `npm ci && npm run build`（前端 vite build；全栈模板则前后端分别构建）→ 制品写入 `/data/releases/{project_id}/{release_seq}/`（`static/` + 可选 `server/` + `manifest.json`{entry, kind: static|node, port?}）→ release.succeeded，state=active（旧 active→superseded），project.status=published，active_release_id 更新。
3. node 型制品：worker 起常驻进程（端口 4300+，nb_releases.artifact 记录），static 型无需进程。
4. api `/apps/:slug/*`：查 project→active_release→manifest：static 用 @fastify/static 服务制品目录（SPA fallback index.html）；node 反代到其端口。回滚=切换 active_release_id 后重启对应进程/换目录。
5. 发布失败：release=failed+build_log，不影响现网 active。

## 9. 管理台配置生效路径（关键验收）

| 配置 | 存储 | 生效点 | 时延 |
| --- | --- | --- | --- |
| 供应商/模型/密钥/默认模型 | nb_providers/nb_models | worker 每 turn 开始时物化 models.json/auth.json；/models 接口实时查库 | 下一轮生成即生效 |
| 模板（系统提示词/脚手架） | nb_templates | 项目创建时快照 template_key；worker 每 turn 重读模板内容 | 下一轮生效 |
| 注册开关/用户选模型开关/生成模型来源/公共 URL | nb_settings | api 每请求读取（带 5s 内存缓存）；生成模型来源同时被 worker 每轮读取 | ~5s（生成侧下一轮） |
| 生成并发/用户配额 | nb_settings | api 入队时校验配额；worker 并发=BullMQ concurrency，settings 变更后调用 worker 的 concurrency 更新（Redis pub/sub `nb:settings`） | 即时 |
| 用户启停/角色 | nb_users | api 每请求校验 status/role | 即时（已发 token 也在下一请求被拒） |
| 预览空闲超时 | nb_settings | worker 定时扫描 | 分钟级 |

## 10. 安全基线（v1）

- 密码：node:crypto scrypt(salt16, keylen64)；JWT HS256 12h；登录限速（Redis 计数 5/min/IP）。
- api_key 存储：AES-256-GCM，密钥=JWT_SECRET 派生（HKDF）；任何接口不回明文（回显 mask）。
- 生成代码边界：pi 扩展 tool_call 守卫——写路径限制在 workspace 内；bash 拒绝 `rm -rf /`、docker、ssh、curl 外发白名单外域名等启发式；容器无 docker socket、非 root（Dockerfile USER node）。
- 预览 iframe：sandbox="allow-scripts allow-forms allow-modals allow-popups allow-same-origin"，referrerPolicy=no-referrer；/preview 反代剥离 Authorization/Cookie 头。
- SSE/事件 payload 脱敏：不含 env、密钥、连接串。

## 11. 里程碑验收（本改造 DoD）

1. `cd deploy && cp .env.example .env && docker compose up -d --build` 一键起平台；`http://localhost:3100` 出登录页。
2. 注册/登录；admin 引导账号可用；非 admin 访问 /admin/* 被拒。
3. 管理台：配置供应商+模型（test 通过）、启用模板、开关注册、调并发——全部落库并在下一轮生成生效。
4. 用户：自然语言创建项目 → 时间线流式展示（消息增量/工具/文件变化）→ 预览 iframe 可交互 → 多轮修改 → 发布 → `/apps/{slug}` 可访问 → 回滚可用。
5. 取消/断线重连（Last-Event-ID 重放）/worker 重启续会话 不丢事件。
6. 本机 `npm run check`（biome+tsgo）通过；platform-* 包 vitest 关键路径测试绿。
