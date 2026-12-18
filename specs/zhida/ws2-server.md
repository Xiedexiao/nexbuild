# WS2 — 平台服务端 platform-server（api lane）

所有权：`packages/platform-server/src/**`、`packages/platform-server/test/**`、platform-server 的 package.json（可加 scripts，不得加新依赖，除非报告说明）。
禁止改动：platform-shared（冻结契约，发现问题报告给 orchestrator）、platform-worker、platform-web、deploy/**、根配置。

## 必读
1. specs/zhida/00-architecture.md（全文，尤其 §5 API、§6 事件、§9 生效路径、§10 安全）
2. packages/platform-shared/src/{constants,events,api,queue,schema}.ts（冻结契约；import 自 "@nexbuild/platform-shared"，schema 自 "@nexbuild/platform-shared/schema"）
3. 参考（只读）：/home/xiedexiao/code/smart-build/platform/backend/app/main.py 及 api 路由组织方式

## 技术约束
- Fastify 5 + drizzle-orm(pg) + ioredis + bullmq(producer) + jose + zod，全部已装好。
- Node ESM；**相对导入必须带 .ts 扩展名**（仓库约定，rewriteRelativeImportExtensions）。
- erasableSyntaxOnly：禁止 enum/namespace/参数属性；用 const 对象 + 联合类型。
- 代码风格：tab 缩进（宽度3）、行宽120；结束前 `npx biome check --write packages/platform-server`。
- 只用 node 24：`export PATH=~/.nvm/versions/node/v24.15.0/bin:$PATH`。
- 类型检查只跑自己：`cd packages/platform-server && npx tsgo --noEmit -p tsconfig.build.json`（不要跑根 npm run check，其他 lane 在写）。

## 交付内容
### 1. 启动与基础设施
- src/index.ts：读 env（PORT/DATABASE_URL/REDIS_URL/JWT_SECRET/WORKSPACES_DIR/RELEASES_DIR/BOOTSTRAP_ADMIN_USERNAME/BOOTSTRAP_ADMIN_PASSWORD/PUBLIC_BASE_URL）→ 连接 pg/redis → 跑迁移 → bootstrap 种子 → 注册路由 → listen 0.0.0.0:PORT。SIGTERM 优雅退出。
- src/db/migrate.ts：手写幂等 SQL（CREATE TABLE IF NOT EXISTS…）与 shared/schema.ts 完全一致，放 src/db/sql/001_init.sql（import 用 fs 读同目录或内嵌模板字符串均可，注意 dist 运行时路径——推荐内嵌字符串常量）；在 `SELECT pg_advisory_xact_lock(...)` 下执行。
- 种子：users 空时创建 bootstrap admin（role=admin）；nb_settings 空时写 DEFAULT_SETTINGS；nb_templates 空时插入默认模板 key="web-app"（name="Web 应用"，systemPrompt/scaffoldPrompt 写一版合理的：产出 Vite+React+TS 单页应用，工作区根即项目根，含 package.json；指令 pi 引擎用中文与用户交流、写 README、npm 依赖仅限公开 registry、禁止读工作区外文件）。
- src/lib/{password.ts, jwt.ts, crypto.ts, errors.ts, audit.ts, settings.ts, events.ts, idempotency.ts, ratelimit.ts}
  - password：node:crypto scrypt(N=2^14,r=8,p=1) `scrypt$N$r$p$salt$hash` 格式，timingSafeEqual。
  - jwt：jose HS256，iss=nexbuild aud=nexbuild-web，12h；claims {sub, username, role}。
  - crypto：**已抽到冻结契约 platform-shared/src/crypto.ts（subpath @nexbuild/platform-shared/crypto）**——hashPassword/verifyPassword/encryptApiKey/decryptApiKey/maskApiKey（scrypt N=2^14 + AES-256-GCM，HKDF info="nexbuild-provider-api-key/v1"，master=JWT_SECRET）。server 直接 import，不得自实现。password 条目同上作废，用 shared hashPassword/verifyPassword。
  - errors：ApiError→统一 `{error:{code,message,details?,retryable?}}`（fastify setErrorHandler），code 用 shared ERROR_CODES。
  - audit：写 nb_audit（admin 动作、登录、发布、取消等）。
  - settings：读 nb_settings（5s 内存缓存），PUT 校验 key ∈ SETTINGS_KEYS 并 zod 校验值类型，写库后 PUBLISH nb:settings。
  - events：**appendEvent(db, redis, conversationId, type, payload, turnId?)** —— 事务内 `UPDATE nb_conversations SET latest_sequence=latest_sequence+1 RETURNING` 取 seq → INSERT nb_events → COMMIT → PUBLISH nb:conv:{id} {conversationId,sequence}。服务端自己的事件（message.created、turn.queued、model.change.*、release.*）都走它。
  - idempotency：Idempotency-Key 头（所有 POST 变更命令必须带）：redis SETNX nb:idem:{key} = sha256(method+path+body)，TTL 24h；命中同 hash → 返回缓存响应（存 redis nb:idem:resp:{key}）；不同 hash → 409 CONFLICT。
  - ratelimit：登录 5/min/IP（redis INCR+EXPIRE），超限 429 RATE_LIMITED。
### 2. 鉴权中间件
- Bearer JWT 解析 → 查 nb_users（每请求，禁用即拒）→ request.user。/auth/login|register、/public/config、/health/* 豁免。admin 路由再校验 role=admin。
### 3. 路由（前缀 /api/v1，全部实现，DTO 用 shared/api.ts）
- auth：register（settings.registration_enabled 关闭→403）、login（限速+审计）、me。
- public：GET /public/config → {registrationEnabled, platformName:"NexBuild"}。
- models：GET /models（enabled models join providers enabled；user_model_selection_enabled=false 时仅 is_default）。
- projects：list（owner 过滤；admin ?all=1）、create（**事务**：建 project(slug=nanoid 风格自实现 8 字符)+conversation+首条 user message 事件+turn(queued)+appendEvent(turn.queued/message.created) → BullMQ QUEUE_GENERATION add GenerationJob；配额：该用户 running/queued turn 数 ≥ max_active_turns_per_user → 429 QUOTA_EXCEEDED；模板默认 settings.default_template_key，可传 templateKey）、get、patch、delete（status=archived）、GET /projects/:id/files（walk WORKSPACES_DIR/{sha256(id)[:24]}，排除 node_modules/.git/.sessions/.pi-agent/.pi-home/dist，返回 WorkspaceFileDto[]；?path= 返回文件内容 WorkspaceFileContentDto，≤512KB 截断，路径必须 resolve 后仍在 workspace 内）。
- conversations：get（含 active/pending model DTO）、POST messages（同 create 的 turn 入队逻辑；conversation.status=queued）、POST select-model（settings 开关校验；idle→active_model_id 即改+事件 model.change.effective；running→pending_model_id+model.change.requested{effectiveFrom:"next_turn"}）、GET events（**SSE**：Accept text/event-stream；after=查询参数或 Last-Event-ID 头 → 先按 seq 分页重放 nb_events（每帧 id:{seq}\nevent:{type}\ndata:{PlatformEvent JSON}\n\n），再 SUBSCRIBE nb:conv:{id} 增量推送（收到通知→查 seq>cursor 的新行推送）；每 15s 写 ":heartbeat\n\n"；req.raw.on("close") 清理订阅；支持 AbortSignal）。
- turns：POST /turns/:id/cancel → 校验归属 → SET nb:cancel:{turnId}=1 EX 3600（redis）+ turn.state 不动（worker 落终态）+ 审计。
- interactions：POST /interactions/:id/respond → 校验归属+pending → 写 answer/answered_by/state=answered + appendEvent(interaction.responded) + PUBLISH nb:inter:{id}（payload: answer JSON）。
- previews：POST /projects/:id/preview（用户活跃 preview 数 < max_active_previews_per_user；upsert nb_previews(state=starting) → QUEUE_PREVIEW add PreviewJob{action:"start"} → 202 PreviewDto）、GET /previews/:id、POST /previews/:id/heartbeat（更新 last_heartbeat_at）、POST /previews/:id/stop（PreviewJob action:"stop"）。
- **preview 反代**：/preview/:previewId/* → 查 nb_previews（state=ready）→ @fastify/http-proxy 动态 upstream http://{worker_host}:{web_port}，websocket:true，rewritePrefix 去掉 /preview/:id 前缀，剥 Authorization/Cookie 头。（fastify http-proxy 支持函数式 upstream 或每请求创建 proxy 实例——用其 `proxyLayer`/动态注册均可，确保 WS upgrade 可用。）
- releases：POST /projects/:id/releases（无进行中 turn；version 默认 v{seq+1}；INSERT release(building) → QUEUE_PUBLISH add PublishJob → 202 ReleaseDto）、GET /projects/:id/releases、GET /releases/:id、POST /releases/:id/rollback（目标 release ∈ {superseded,offline} → 事务切换 active/superseded + project.active_release_id/status + 审计 + 事件）、POST /releases/:id/offline（active→offline，project.status 回 preview_ready 或 draft，active_release_id=null）。
- **/apps 服务**：GET /apps/:slug/* → project(slug) → active release(state=active) → 读 {artifact_path}/manifest.json：kind=static → 从 artifact_path/static 服务文件（no SPA-fallback 前先试精确路径，再 index.html；Cache-Control: no-cache for html, 1y immutable for /assets/）；kind=node → 反代 http://worker:{runtime_port}。无 active → 404 JSON。此路由**无需登录**（发布应用公开访问；v1 不做 visibility）。
- admin（role=admin）：
  - GET /admin/overview → OverviewDto（各计数 + generation_concurrency 当前值）。
  - users：GET（分页 ?limit&offset）、POST（adminCreateUserRequest）、PUT /:id（role/displayName/password 重置）、POST /:id/enable、POST /:id/disable（不能停用/降级自己）。
  - providers：GET（ProviderDto，key 只回 mask）、POST、PUT /:id、DELETE /:id（有 models 引用→409）、POST /:id/test（用其 baseUrl+key 发一个最小请求：openai-completions → GET {base}/models 或 POST {base}/chat/completions max_tokens=1；anthropic-messages → POST {base}/messages；10s 超时；返回 {ok, message}）。
  - models：GET（含 provider 名）、POST（同 provider 下 modelId 唯一；isDefault=true 时事务内清其他 default）、PUT、DELETE、POST /:id/test（同 provider test 但用该 model 发 1 token 请求）、POST /:id/set-default。
  - templates：GET、POST、PUT /:id（每次内容变更 version+1）、DELETE /:id（被 project 引用→仅允许 disable）。
  - settings：GET（合并 DEFAULT_SETTINGS）、PUT（部分更新，校验键值）。
  - GET /admin/releases?limit&offset（全平台，join project 名/slug）。
  - GET /admin/audits?actor_id&action&resource_type&limit&offset。
  - GET /admin/token-usage?from&to（TokenUsageSummaryDto：总量+按模型+按用户聚合）。
- health：GET /health/live → 200；GET /health/ready → pg+redis ping 成功才 200（挂在 /api/v1 前缀外，直接根路径）。
### 4. 静态托管 SPA（可选低优先）：生产由 nginx 托管，服务端不需要。
### 5. 测试（vitest，packages/platform-server/test/）
- password hash/verify 往返；jwt 签发/校验/过期；crypto 加解密+mask；idempotency hash 逻辑（可 mock redis 接口）；settings 校验。不测需要真 pg/redis 的路径。
- 跑法：`cd packages/platform-server && npx vitest --run`（无 vitest.config 就加一个，参考 packages/server/vitest.config.ts）。

## 验收
- `npx tsgo --noEmit -p tsconfig.build.json` 0 错；biome 过；vitest 绿。
- 所有 §5 spec 端点实现且 DTO 与 shared/api.ts 一致。
- SSE 端点本地可 curl 验证（可用 DATABASE_URL 指向 orchestrator 稍后提供的实例；若无 DB 可用，至少保证代码逻辑评审级正确 + 单测覆盖纯函数）。
