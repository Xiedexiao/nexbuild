# 智搭改造验证记录（06-verification）

> 验收标准：[00-architecture.md §11](00-architecture.md)（DoD 6 条）。执行：协调会话 + 5 个 WS 工作流。
> 环境：本机 node v24.15.0；docker 28.5.1/compose v2.40；pg 16-alpine、redis 7-alpine；LLM=scripts/mock-provider.mjs（OpenAI 兼容 mock，无真实模型调用）。

## 1. 静态门禁（门禁 C）

| 检查 | 结果 | 时间 |
|---|---|---|
| 根 `tsgo --noEmit`（全仓 src+test，含 pi 包与 platform-shared/server/worker） | ✅ exit 0 | 19:4x |
| vitest platform-shared | ✅ 1 文件 / 7 用例 | 19:4x |
| vitest platform-server | ✅ 23 文件 / 175 用例 | 19:4x |
| vitest platform-worker | ✅ 12 文件 / 152 用例（WS3 锁修复后待重跑） | 19:4x |
| platform-web `tsc --noEmit` | ✅ exit 0 | 19:4x |
| platform-web `vite build` | ✅ 838ms（chunk>500kB 提示为 antd 体积，非错误） | 19:4x |
| biome 四包 | 🔄 shared/server/web 干净；worker 待 WS3 收尾 | |
| docker build：nexbuild-api:test / nexbuild-web:test / nexbuild-worker:test | ✅ / ✅ / ✅（api 镜像需在 WS2 preview 修复后重建，见 §4） | 19:0x-19:2x |

## 2. Runbook A 本机全流程（api:8100 + worker + mock:18099 + pg:5433 + redis:6380）

冷启动：dev DB 曾混入外部手写迁移导致 drizzle journal 冲突 → `DROP SCHEMA public CASCADE` 重置后 **api 从零迁移 15 表 + bootstrap admin 创建成功**（生产 Docker 为全新卷，无此问题；该事故记录用于说明迁移体系唯一性）。

| # | 步骤 | 证据 |
|---|---|---|
| A1 | admin 登录（bootstrap）→ JWT | accessToken 三段 JWT，claims sub/role/iss=nexbuild/aud=nexbuild-web |
| A2 | 注册普通用户 alice | 200 + token(role=user) |
| A3 | 管理台建 provider（mock, openai-completions, apiKey=mock）| ProviderDto：apiKeyMasked、hasApiKey:true（密文入库不回显） |
| A4 | provider :test | `{ok:true,"GET /models succeeded"}`（真调 mock 上游） |
| A5 | 建 model（isDefault）+ GET /models | ModelOptionDto 含 providerName |
| A6 | POST /projects（自然语言） | 201：projectId+conversationId+messageId+turnId；入队 nb:generation |
| A7 | worker 消费 → pi RPC（mock）→ 生成 | worker 日志 job start→turn completed(622ms, usage 84/128)；workspace `sha256(projectId)[:24]` 下 **index.html("NexBuild Mock App")+AGENTS.md 落盘** |
| A8 | 事件流 | nb_events 18 条 sequence 连续无空洞：conversation.created→message.created→turn.queued→run.state.changed(queued)→turn.started→agent.progress→message.delta/completed→tool.started/completed→**agent.file.changed**→turn.completed→run.state.changed |
| A9 | SSE | `GET /conversations/{cid}/events?after=0`：`retry:3000`+帧 `id:{seq}/event:{type}/data:{PlatformEvent}`；`after=15` 续传 3 帧 |
| A10 | 迭代轮（会话续接） | 第二条消息→turn completed(2s)；事件累计 44；`.sessions/` 仍 1 个 JSONL（switch_session 复用） |
| A11 | 预览 | POST preview→starting→**ready(2s, port 4100)**；经 api 代理 `GET /preview/{id}/`=200 正确内容、SPA fallback=200、未知 id=404 信封（代理修复后实测） |
| A12 | 发布 | POST releases→building→**active(2s)**；`GET /apps/{slug}/`=200 发布内容；release2→active 切换→**rollback→activeReleaseId 回 r1**、/apps 内容正确 |
| A13 | 设置生效 | `registration_enabled=false`→注册 **403**（秒级）；改回 true 恢复 |
| A14 | **模板配置生效（DoD 核心）** | admin 改模板 scaffoldPrompt 加 MARKER→新项目生成→**worker 侧 session JSONL 检出 MARKER-TEMPLATE-EFFECT-9527**（下一轮生效，零重启） |
| A15 | 模型配置生效路径 | provider/model 每轮由 worker 物化 models.json（0600）→ 引擎经其调用；:test 直通上游。（多模型切换矩阵在 Runbook B 复验） |
| A16 | 取消 | POST cancel→worker 日志 "cancel requested; aborting engine"→**turn=cancelled**、cancelKey 清理 |
| A17 | 用量/审计/概览 | nb_token_usage 3 行(252/384)；nb_audit 13 行；/admin/overview 聚合正确（含 BullMQ 队列深度）；/admin/token-usage byModel/byUser 正确 |
| A18 | 权限边界 | alice 访问 admin 项目→**404**；/admin/users→**403**；GET /projects→`[]`（数据范围） |
| A19 | 崩溃恢复（DoD #5） | 第一轮演练发现缺陷：SIGKILL 后同 turnId 陈旧 wslock(TTL900s) 阻塞恢复（手动清锁后 completed+会话续接）。WS3 修复（takeOverStaleWorkspaceLock：值==turnId 且 turnlease 缺失→覆盖接管；5 回归用例）。**第二轮演练全自动通过**：turn 运行中 SIGKILL（state=running、wslock 陈旧自持、lease TTL119s）→重启 worker→~134s（lease 过期+重投周期）日志 "took over stale workspace lock from a crashed incarnation"→turn completed+同一 .sessions 文件续接。重复 job 竞争由 turnLease NX 收敛（双日志单执行，符合设计） |

## 3. Runbook B Docker 全栈（已执行，全部通过）

冷启动：infra/旧栈 `down -v`（全新卷）→ `docker compose --env-file deploy/.env up -d --build`（三镜像重建，含 WS2 代理修复与 WS3 锁修复）→ `--profile mock up -d mock`。容器状态：permissions Exited(0)、postgres/redis/api/worker/web 全部 **healthy**、mock Up。

| # | 步骤 | 证据 |
|---|---|---|
| B1 | nginx :3100 健康链 | `/api/v1/health/live` 200；SPA index 含 #root；`/api/v1/public/config` 正常；`/health/ready` pg+redis 双 true |
| B2 | bootstrap admin 登录 | role=admin JWT |
| B3 | 管理台配置模型（DoD §11.3） | provider(baseUrl=http://mock:18099/v1) 创建+`:test`→`{ok:true}`（compose 内网真调 mock）；model set-default；**后续生成即走该配置** |
| B4 | 创建项目→容器内生成 | turn completed(~8s)；`docker exec worker ls /data/workspaces/*` → AGENTS.md+index.html（共享卷） |
| B5 | 预览（nginx→api→worker 三层代理链） | preview ready；`GET :3100/preview/{id}/` = **200** `<title>NexBuild Mock App</title>` |
| B6 | 发布+公开访问 | release building→**active(2s)**；`GET :3100/apps/{slug}/` = **200** 正确标题 |
| B7 | 回滚（DoD §11.4） | release2→active；rollback→activeReleaseId 切回 r1；/apps 仍 200 |
| B8 | **worker 容器 SIGKILL 恢复（DoD §11.5）** | `docker restart -t 0` 于生成中→compose 自动拉起→"workspace locked...requeueing"×3（lease 存活期正确拒接管）→turnlease 过期→**"took over stale workspace lock from a crashed incarnation"→turn completed（~125s 全自动）** |
| B9 | SSE 经 nginx 续传 | after=53（latest 56）→恰 3 帧（Last-Event-ID 语义） |
| B10 | 权限边界经 nginx | 新用户 bob：他人项目 **404**、/admin/users **403**、自有项目 `[]` |
| B11 | 设置即时生效经 nginx | registration_enabled=false→注册 **403**（含 5s 缓存窗口后） |
| B12 | web 资产 | `assets/index-*.js` 经 nginx **200**（immutable 缓存头） |

**事故记录（环境类，非代码缺陷）**：B 轮首跑失败——本机 drill 遗留的 local worker 进程未被 job 取消杀净，经 compose 映射的 5433/6380 接入同一 pg/redis，以其（不同的）JWT_SECRET 抢占生成 job 导致 api_key 解密失败。清杀残留进程后重跑全绿。教训已记：compose 调试口（5433/6380）会与本机进程共享队列，集成演练前必须确认无本机残留 api/worker。

## 3b. 最终门禁（合并终态复跑）

| 检查 | 结果 |
|---|---|
| 根 `tsgo --noEmit`（全仓） | ✅ exit 0 |
| biome 四包（server/worker/shared/web-src） | ✅ exit 0 |
| vitest：shared / server / worker | ✅ 7 / 175 / 157 全绿 |
| platform-web `tsc --noEmit` + `vite build` | ✅（§1） |
| 三镜像 docker build + compose 全栈 healthy | ✅（§3） |

## 3c. DoD §11 对照

1. ✅ `cd deploy && cp .env.example .env && docker compose up -d --build` 一键起；:3100 出 SPA（index+assets+public/config 全 200；像素级浏览器确认见 §4.5 说明）
2. ✅ 注册/登录/bootstrap admin；非 admin 访问 /admin API 403（前端 /admin/* 路由守卫 role=admin）
3. ✅ 管理台配置生效：供应商+模型（:test 通过→生成实走 mock）、模板 MARKER 实验（A14）、注册开关（A13/B11）、并发热调（WS3 订阅 nb:settings 实现+测试）
4. ✅ 用户旅程：创建→SSE 时间线（delta/tool/file.changed/turn 生命周期，seq 连续）→预览 iframe URL→多轮修改（会话续接）→发布→/apps/{slug}→回滚
5. ✅ 取消（A16）；SSE 断线重连 Last-Event-ID 补齐（A9/D3）；worker 重启续会话不丢事件（A19×2 + B8，含陈旧锁自动接管修复）
6. ✅ 根 tsgo+biome 全绿；platform-* vitest 关键路径 339 用例全绿

## 4. 已知缺口（v1 记录在案，不阻塞验收）

1. node 型发布制品（生成应用带自建后端）：v1 只留结构位，发布走 static 契约；node 型回滚仅切 DB 指针（worker 进程重启待 v2）。
2. RpcClient 桥接使用窄化 cast 访问私有 process 字段（extension_ui_response/exit 监听）——pi 升级需冒烟验证（WS3 报告 §三.1）。
3. usage 提取依赖 provider 流式回报（supportsUsageInStreaming），不回 usage 的上游记 0。
4. SSE 401 前端仅提示不强制登出（WS4 遗留建议）；antd 主 chunk 731kB 可 manualChunks 优化。
5. 浏览器级 UI 人工走查（DoD §11.1 "出登录页"的像素级确认）需真实浏览器；本记录以 curl 级证据替代（index.html/assets/API 经 nginx 全通）。
