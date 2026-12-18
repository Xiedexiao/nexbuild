# WS3 — 生成引擎 platform-worker（engine lane）

所有权：`packages/platform-worker/src/**`、`packages/platform-worker/test/**`、platform-worker 的 package.json（不得加新依赖，除非报告说明）。
禁止改动：platform-shared（冻结契约）、platform-server、platform-web、deploy/**、根配置、packages/coding-agent 等 pi 包源码（只消费）。

## 必读
1. specs/zhida/00-architecture.md（尤其 §6 事件、§7 生成/预览管线、§8 发布、§9 生效路径）
2. packages/platform-shared/src/*（契约：schema/events/api/queue/constants；事件写入必须用 PlatformEvent 词汇）
3. pi 引擎集成面（本仓库源码）：
   - packages/coding-agent/docs/rpc.md（RPC 协议：JSONL stdin/stdout，按 \n 切分；命令 prompt/abort/get_entries/set_model/switch_session/new_session；事件 message_update/tool_execution_*/turn_*/agent_settled/extension_ui_request…）
   - packages/coding-agent/src/modes/rpc/rpc-client.ts（RpcClient：new RpcClient({cliPath,cwd,args,env}) → start()/prompt()/abort()/onEvent()）
   - packages/coding-agent/docs/models.md + src/config.ts（models.json 格式：{providers:{name:{baseUrl,api:"openai-completions"|"anthropic-messages",apiKey,models:[{id}]}}}；agentDir=HOME/.pi/agent；PI_CODING_AGENT_SESSION_DIR / --session-dir）
   - packages/coding-agent/docs/extensions.md（扩展：registerTool、on("tool_call") 守卫 block、ctx.ui.select/confirm/input → RPC 的 extension_ui_request/response）
   - packages/coding-agent/examples/rpc-extension-ui.ts（extension UI 走 RPC 的示例）

## 技术约束
- 与 WS2 相同（node24 PATH、.ts 相对导入、erasableSyntaxOnly、tab 宽3 行宽120、biome、只 typecheck 自己包：`cd packages/platform-worker && npx tsgo --noEmit -p tsconfig.build.json`）。
- pi CLI bundle 路径：env PI_CLI_PATH，默认 resolve 到仓库 `packages/coding-agent/dist/bundle/cli.js`（用 import.meta.url 相对定位，找不到时启动报错并提示先 npm run build）。**集成验证需要 pi 构建产物**：`npm run build`（根，若未构建）。

## 交付内容
### 1. 进程骨架 src/index.ts
- env：DATABASE_URL、REDIS_URL、WORKSPACES_DIR、RELEASES_DIR、WORKER_CONCURRENCY、PI_CLI_PATH、PUBLIC_BASE_URL、JWT_SECRET（apiKey 解密 master secret：**import { decryptApiKey } from "@nexbuild/platform-shared/crypto"**，冻结契约，不得自实现 HKDF）。
- drizzle pg + ioredis；BullMQ Worker×3：QUEUE_GENERATION（并发=settings.generation_concurrency，初始值启动时读库；SUBSCRIBE nb:settings 收到通知后重读并 worker.concurrency 更新）、QUEUE_PREVIEW（并发 4）、QUEUE_PUBLISH（并发 1）。
- 心跳：每 30s touch /tmp/nb-worker-alive（docker healthcheck 用）。
- 启动孤儿恢复：nb_turns state ∈ {running,waiting_user} 且 redis nb:turnlease:{id} 不存在 → attempt<3 重新入队 GenerationJob{attempt+1}，否则置 failed + 事件 turn.failed。
- 优雅退出：SIGTERM → workers.close() → 杀掉所有 pi 子进程（进程组）。
### 2. 生成处理器 src/generation/*
每 job：
1. 读 turn/conversation/project/template/model(+provider)；终态 turn 直接跳过。
2. 租约：SET nb:turnlease:{turnId} NX EX 120，30s 续期；SET nb:wslock:{projectId} NX EX 900（拿不到→延后 30s 重入队，attempt 不变）；订阅 nb:cancel:{turnId}（或 5s 轮询 EXISTS）→ abort。
3. workspace：`{WORKSPACES_DIR}/{sha256(projectId).slice(0,24)}`；不存在则 mkdir + 写模板脚手架说明（见 4）。
4. **配置物化（管理台生效点）**：每次 turn 都重写：
   - `{ws}/.pi-home/.pi/agent/models.json`：由 nb_providers(api,base_url,解密 key)+nb_models(enabled) 生成 pi models.json（openai-completions → api:"openai-completions"；anthropic-messages → api:"anthropic-messages"；models:[{id:modelId}]）。
   - `{ws}/.pi-home/.pi/agent/auth.json` 不需要（key 已内联 models.json 的 provider.apiKey 字段——验证 pi 的 models.json 是否支持内联 apiKey，见 docs/models.md；不支持则写 auth.json {providerName: apiKey}）。
   - `{ws}/AGENTS.md`：template.systemPrompt + 平台规则段（中文；禁止越出工作区、npm 只用公开 registry、产出必须能 vite build 等）。每 turn 刷新 → **管理台改模板下一轮即生效**。
5. turn 置 running + 事件 turn.started{modelRef} + run.state.changed{running} + conversation.status=running；model 选择：conversation.pending_model_id 非空 → 提升为 active（清 pending，事件 model.change.effective）。
6. spawn：RpcClient({cliPath, cwd: ws, args: ["--session-dir", `${ws}/.sessions`, "-e", platformExtPath]，env: {...process.env 剔除敏感, HOME: `${ws}/.pi-home`, PI_OFFLINE: undefined}})。首 turn：new_session；续 turn：conversation.engine_session_ref 非空 → switch_session(ref)，空则 new_session 并把 sessionFile 存回 engine_session_ref（RpcClient 事件或 get_state 可拿）。
7. prompt：首 turn = template.scaffoldPrompt + "\n\n用户需求：" + user message；续 turn = user message。
8. **事件归一化**（onEvent → appendEvent 本地实现，与 WS2 同规则：事务取 seq→插 nb_events→PUBLISH nb:conv:{id}）：
   - message_update(text_delta) → 聚合器（≥250ms 或 ≥2KB 刷出）→ agent.message.delta{messageId,delta}
   - message_update(thinking_delta) → agent.reasoning.delta（同聚合器分通道）
   - message_end → agent.message.completed{content,usage}
   - tool_execution_start → agent.tool.started{toolCallId,tool,argsSummary(截断120),path(args.path/command 摘要)}
   - tool_execution_end → agent.tool.completed{ok,resultSummary(截断512),durationMs}；tool ∈ {write,edit} → 追加 agent.file.changed{path,change}（write=created|modified 由首次见该路径判断，简化：一律 modified，新文件检测可用 fs.existsSync 前查）
   - turn_start/turn_end/agent_start/agent_settled → run.state.changed / turn.completed{usage}
   - extension_ui_request → 见 9
   - 子进程 exit 非 0 / error 事件 → turn.failed{error} + run.state.changed{failed}
   - usage 累计 → nb_token_usage 行（turn 结束时写）。
9. **交互（ask_user）**：平台扩展（见 10）注册的 ask_user 工具走 ctx.ui.select/confirm/input → RPC extension_ui_request → worker：INSERT nb_interactions(kind,prompt{question,options,required,uiRequestId},state=pending) + 事件 interaction.requested + turn.state=waiting_user + run.state.changed{waiting_user}；然后等待：SUBSCRIBE nb:inter:{interactionId}（api 在用户回答后 PUBLISH answer）→ rpc.extensionUiResponse(requestId, answer)（按 RpcClient 实际方法名）→ interactions.state=answered + 事件 interaction.responded + turn 回 running。30 分钟超时 → state=expired + 以"用户未响应，采用默认"回应引擎。技术权限类请求（扩展里标 auto=true 的）自动批准：直接 respond，不建 nb_interactions 行，记事件 interaction.responded{auto:true}。
10. **平台扩展** src/engine/platform-ext.ts（编译进 dist，spawn 时 -e 指 dist 路径）：
    - registerTool ask_user（TypeBox 参数 {question, options?, kind: "select"|"confirm"|"input"}）→ ctx.ui 对应方法。
    - on("tool_call") 守卫：write/edit/read 的 path resolve 后必须在 cwd 内，否则 block{reason}；bash command 黑名单（rm -rf /、mkfs、dd of=/dev、shutdown、docker、ssh、sudo、curl|wget 管道执行等启发式）→ block。守卫 block 事件 → agent.progress.updated{step:"policy",message:reason}。
11. 取消/异常：cancel → rpc.abort() → 等 agent_settled/exit → turn.cancelled 事件 + state=cancelled；子进程崩溃 → failed；无论何种终态：释放 wslock/turnlease、conversation.status=idle|failed|cancelled、BullMQ job 完成。
### 3. 预览处理器 src/preview/*
- start：读 project → workspace；端口 = 4100-4199 里第一个可 bind 的（net.createServer 试 bind 后关闭）；检测布局：ws/frontend/package.json 存在→前端目录=frontend；否则 ws 根。若无 node_modules → `npm install --no-audit --no-fund`（子进程，输出摘要进事件 agent.progress.updated）。spawn `npx vite --port {p} --host 0.0.0.0 --strictPort --base /preview/{previewId}/ --config {ws}/.pi-home/vite.platform.config.ts`——该 config 由 worker 生成（re-export 项目 config 并覆盖 base/hmr：server.hmr.clientPort = PUBLIC_BASE_URL 的端口，host 留空走同源）。vite 进程 exit → state=failed。就绪探测：GET http://127.0.0.1:{p}{base} 返回 <500（60s 超时）→ nb_previews(state=ready, web_port) + 事件 preview.ready{url:"/preview/{id}/"}。
- 生成的应用若有后端（ws/backend/package.json，v2 才有）：v1 只起前端，apiPort=null。
- stop：kill 进程组 → state=stopped + 事件 preview.stopped。
- 空闲回收：每 60s 扫 nb_previews state=ready 且 last_heartbeat_at < now - settings.preview_idle_timeout_minutes → stop。
### 4. 发布处理器 src/publish/*
- 读 release/project/workspace；事件 release.started（发到项目最新 conversation）。
- 冻结：tar.gz 源码（排除 node_modules/.git/.sessions/.pi-home/.pi-agent/dist）→ sha256 → source_digest。
- 构建：有 package.json → `npm install --no-audit --no-fund`（若 node_modules 缺失）→ 若有 build script：`npm run build`，env 注入 `VITE_BASE=/apps/{slug}/`（vite base 子路径）；产物目录 dist（或 build）→ 拷到 `{RELEASES_DIR}/{projectId}/{releaseSeq}/static/`；无 build script 且存在 index.html → 直接拷静态源文件。失败 → release.failed + build_log（尾部 8KB）+ 事件 release.failed。
- manifest.json：{kind:"static", entry:"index.html", createdAt, sourceDigest}。node 型（v2）预留 kind:"node"。
- 激活事务：旧 active→superseded；本 release→active+published_at；project.active_release_id/status=published；事件 release.succeeded{url:"/apps/{slug}/"}；审计由 api 侧写（worker 不写 nb_audit）。
### 5. 共享 lib
- src/lib/db.ts（drizzle 实例）、src/lib/events.ts（appendEvent，与 WS2 规则一致）、src/lib/redis.ts、src/lib/proc.ts（spawn 进程组管理：detached+process group kill）、src/lib/workspace.ts（路径/digest/tar）。
### 6. 测试（vitest）
- 事件归一化纯函数（rpc 事件 → PlatformEvent 映射，含 delta 聚合器 flush 逻辑）；守卫黑名单判定；端口分配（mock bind）；manifest/构建产物路径逻辑。引擎全链路测试不做（需真模型 key）。

## 验收
- tsgo 0 错、biome 过、vitest 绿。
- 若本机可跑 pg/redis（orchestrator 会起 infra），做一次真实冒烟：手插一条 provider/model（可用假 key 验证到"turn.failed 且错误可读"即可，不算失败）+ 走一次 generation job，验证事件落库。做不到就在报告说明。
