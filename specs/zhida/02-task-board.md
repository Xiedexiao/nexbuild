# 智搭任务板 — Task Board（WS1-WS5）

> 技术基线：[00-architecture.md](00-architecture.md)（权威）。所有权边界见其 §3。
> 状态：⏳ 待开始 / 🔄 进行中 / ✅ 完成（附证据）。共享冻结区改动由协调会话统一落盘。

## 协调（本会话）

| 任务 | 状态 | 证据 |
|---|---|---|
| 调研 smart-build（管理台/认证/发布/docker/数据层/前端 3 份报告） | ✅ | 会话记录 |
| 调研 pi 引擎集成（SDK/RPC/模型/会话/门禁 报告） | ✅ | 会话记录 |
| 采纳 00-architecture.md 基线；清理冲突脚手架（packages/zhida-*） | ✅ | git status |
| 冻结区增补：platform-shared/src/crypto.ts（scrypt/AES-256-GCM/mask）+ ./crypto 子路径导出 + 根 tsconfig paths + dist 重建 | ✅ | packages/platform-shared |
| server/worker 增加 test 脚本 + vitest.config.ts（源级 alias） | ✅ | 两包根目录 |
| platform-shared 测试基建（vitest.config + crypto 单测 7 绿 + biome 干净） | ✅ | platform-shared/test/crypto.test.ts |
| 冻结区增补 2：constants.ts `splitQueueKey`（bullmq 6.x 禁队列名含 ":"；生产/消费两端统一 name+prefix 拆分，dist 已重建并运行时验证） | ✅ | WS2/WS3 已收到统一约定 |
| 并行写入冲突协议下发五路（features/user 确认存在外部写入者；一律"写前重读、合并勿覆盖、增量修补、报告注明"） | ✅ | 子代理消息 |
| 冻结区增补 3：constants.ts `interactionChannel`（WS2/WS3 两端统一 import）；schema.ts 格式修复 | ✅ | dist 重建+验证 |
| 裁决：追认外部对根 biome.json 的修改（.tsx include 全仓仅命中 platform-web；a11y override 限 platform-web；runbook 门禁 C 依赖之） | ✅ | biome 实测：web 31 文件/server 50 文件干净 |
| 02-task-board.md（本文件） | ✅ | |
| 启动 5 个 WS 子代理并行实施 | 🔄 | |
| 汇合后：根 `tsgo --noEmit` + biome + 各包 vitest 全绿 | ✅ 终态复跑：根 tsgo 0、biome 四包 0、vitest 7/175/157、web tsc+vite ✅ |
| 集成验证：compose 全栈起 + 全旅程（DoD §11） | ✅ Runbook A 19 项 + Runbook B 12 项全过，证据固化于 [06-verification.md](06-verification.md)；DoD §11 六条对照全勾 |

### Runbook A 本机集成实测记录（协调会话，19:2x-）

已通过：api 冷启动（drizzle 迁移+bootstrap admin）✅；login/register ✅；provider :test（真调 mock 18099）✅；model set-default ✅；POST /projects → worker 消费 → pi RPC 生成 → index.html("NexBuild Mock App") 落盘 ✅；事件 18 条连续（delta/tool/file.changed/turn 生命周期）✅；SSE 重放+after 续传 ✅；迭代轮（会话续接，1 个 session 文件复用）✅；preview 行 starting→ready(2s) ✅；release building→active(2s)、/apps/{slug}/ 正确服务 ✅；release2+rollback→active 切回 ✅；registration_enabled=false→注册 403（即时生效）✅；模板 scaffoldPrompt 修改→下一轮生成会话含 MARKER（**管理台配置生效 DoD 核心项**）✅；cancel→abort→cancelled+key 清理 ✅；nb_token_usage 3 行(252/384 tokens)、admin overview/token-usage 聚合 ✅；alice 越权 404/admin 403/自有列表 [] ✅；worker SIGKILL 崩溃演练：孤儿扫描 turnlease 过期后重入队→（手动清陈旧 wslock 后）completed+会话续接 ✅。

待修（均已转办）：
1. ~~[WS2] /preview/{id}/ 代理 404~~ **✅ 已修复并实测**：手写 node:http 管道代理（lib/proxy.ts，原样透传 URL+query、剥敏感头、WS upgrade 双向 pipe）；实测 200+正确内容、SPA fallback 200、未知 id 404 信封、stop/start 循环正常；WS2 全量验证 175/175。
2. [WS3] 崩溃后同 turnId 重入队被自己的陈旧 wslock(TTL900s) 卡 30s 循环——需"值==turnId 且 turnlease 缺失→接管覆盖"分支+回归测试；手动 DEL 后恢复语义已验证（turn completed+会话续接）。修复中。
3. 环境备注：主机 8080 被系统 nginx 占用（api 本地跑 8100）；18099 已有架构会话起的 mock-provider（要求 Authorization 头，apiKey=mock）；dev DB 曾混入外部手写迁移与 drizzle journal 冲突→已 DROP SCHEMA 重置后冷启动验证（Docker 全新卷无此问题）。

## WS1 部署（deploy/**, scripts/dev-*.sh）

**✅ 已交付**：compose（permissions init 服务实测 exited(0)+卷属主 1000、redis 6380 调试口、worker 补 JWT_SECRET/PLATFORM_EXT_PATH、WORKER_HOST/PI_CLI_PATH）；Dockerfile.api/worker/web（单阶段 /app、--chown、NODE_ENV 位置修复、EXDEV 兜底）；nginx web.conf（缓存/安全头/SSE/WS）；.env.example；scripts/dev-platform.sh **实跑验证通过**（pg/redis healthy→api 连库建 bootstrap admin→trap 清理）；.dockerignore；README FAQ×5。镜像实测：**api ✅**（1m12s）、**web ✅**（31s/102MB）、worker ❌ 仅卡 WS3 半成品 8 处 TS 错误（已转 WS3，修复后 1-2 分钟可出）。遗留：队列名冒号 fatal 由 splitQueueKey 解决（非契约改名）；worker slim 镜像无 python3/make/g++（README §9 权衡）；验收用 *:test 标签镜像；pg/redis 容器仍在运行可复用。

| 任务 | 状态 |
|---|---|
| compose 校验（config）+ 与基线 §2 对齐（web:3100/api/worker/pg/redis、卷、内网、pg 调试口 127.0.0.1:5433） | ⏳ |
| Dockerfile.api / Dockerfile.worker（npm ci --ignore-scripts → shared→server/worker 构建 → 非 root 运行；worker 含 pi bundle cli.js + git + ripgrep） | ⏳ |
| Dockerfile.web（vite build → nginx；web.conf：SPA + /api /preview(WS) /apps 反代 + SSE 关缓冲） | ⏳ |
| .env.example 全量（JWT_SECRET/BOOTSTRAP_ADMIN_*/POSTGRES_*/端口） | ⏳ |
| scripts/dev-platform.sh 本机一键开发（pg/redis 容器 + migrate + api + worker + vite） | ⏳ |
| deploy/README.md（部署与运维手册） | ⏳ |
| 三个镜像 docker build 实测通过 | ⏳ |

## WS2 服务端（packages/platform-server/src/**）

**✅ 已交付（终报）**：tsgo(src+test) 0 错、vitest 23 文件/175 用例全绿、biome 干净、drizzle 迁移 0000（15 表）+0001（11 索引）+advisory lock。src 6.2k 行/test 4.3k 行；外部初版约 60% 按协议整合（修正冒号队列崩溃/403→404/配额/迁移体系/模板文本等）。端点全表见其报告；集成实测通过（runbook A 记录）；preview 代理 404 已修（手写管道，实测 200/SPA fallback/404 信封/头剥离）。偏差均有依据（jobId 连字符、用户侧 POST 必带 Idempotency-Key、offline 保持 status、rollback 目标集、overview 超集 queues）。遗留缺口：node 型制品回滚需 worker 侧进程重启（转 WS3 待办）；SSE 需 Authorization 头（WS4 sse.ts 已用 fetch 流式，兼容）。

| 任务 | 状态 |
|---|---|
| 入口：env→pool→drizzle→迁移→种子（bootstrap admin/默认设置/默认模板）→Fastify listen→优雅停机 | ⏳ |
| drizzle.config.ts + 生成迁移 SQL + 启动 migrate | ⏳ |
| 认证：register/login/me、scrypt、jose JWT HS256 12h、Redis 登录限速、每请求 DB 校验 status/role | ⏳ |
| 设置服务：nb_settings 5s 缓存读 + GET/PUT /admin/settings（白名单键） | ⏳ |
| projects/conversations/messages/turns/interactions 路由（配额校验、幂等键、入队 nb:generation） | ⏳ |
| SSE：/conversations/:id/events（重放+订阅+15s 心跳+Last-Event-ID） | ⏳ |
| GET /models（user_model_selection_enabled 语义）+ select-model | ⏳ |
| preview：入队/查询/心跳/停止 + /preview/:id/* 反代（WS、剥 Authorization/Cookie） | ⏳ |
| releases：创建入队/列表/详情/回滚/下线 + /apps/:slug/* 静态服务（SPA fallback）/node 反代 | ⏳ |
| admin：overview/users/providers(:test)/models(:test,set-default)/templates/releases/audits/token-usage + 审计写入 + api_key 加密不回显 | ⏳ |
| 统一错误信封 + 越权 404 | ⏳ |
| 离线单测（纯逻辑 + fastify.inject + 假 db/redis） | ⏳ |

## WS3 引擎（packages/platform-worker/src/**）

**✅ 已交付（含集成期缺陷修复）**：整合外部产出+6 点裁决落实（interactionChannel/PI_CODING_AGENT_DIR/argsSummary 200/seq 同事务方案/models.json 精简+8192/超时 30min）；补缺 preview 静态模式（assets/static-server.mjs）、validate、orphan queued-重入队、waitForSchema。验证：tsgo 0、vitest 13 文件/**157** 用例、biome 干净、platform-ext 加载冒烟（守卫拦截 rm -rf / 与路径逃逸）。**集成缺陷修复**：崩溃后同 turnId 陈旧 wslock 阻塞恢复→takeOverStaleWorkspaceLock（值==turnId 且 lease 缺失→接管）+5 回归用例；本机与 Docker 双演练通过（~125-134s 全自动恢复+会话续接）。attempt 语义厘清：orphan 路径 INCR（nb:turnrecover）、BullMQ stalled 重投不计数（竞争≠恢复）。缺口留档：node 型制品 v2、RpcClient 私有字段桥接（pi 升级需冒烟）、usage 依赖上游流式回报。

| 任务 | 状态 |
|---|---|
| 入口：等 schema 就绪 → 3 个 BullMQ Worker（generation/preview/publish）+ 并发热调（nb:settings pubsub）+ 优雅停机/孤儿恢复 | ⏳ |
| 配置物化：nb_providers/nb_models → workspace/.pi-agent/{models.json,auth.json}（decryptApiKey） | ⏳ |
| RpcClient 驱动：绝对 cliPath、--session-dir、-e platform-ext、首轮 scaffold+需求、续轮 switch_session | ⏳ |
| platform-ext.ts：tool_call 守卫（写路径限制/危险命令拦截）+ extension_ui_request→nb_interactions+事件 + 技术权限自动批准 | ⏳ |
| 事件归一化：pi 事件→EventPayloadMap（delta 节流 250ms、工具摘要截断 512、file.changed diff）+ 事务内 sequence 分配 + PUBLISH | ⏳ |
| 取消：nb:cancel:{turn_id} 订阅/轮询 + abort；usage→nb_token_usage/turns.usage | ⏳ |
| preview 处理器：4100-4199 端口、vite dev 子进程（base=/preview/{id}/）、健康检查、心跳、闲置回收 | ⏳ |
| publish 处理器：冻结 tar+sha256 → npm ci/build（如有）→ /data/releases/{project}/{seq}/{static|server}+manifest → node 型常驻进程（4300+）→ 原子激活 → 事件 | ⏳ |
| 离线单测（事件映射/物化/端口分配/清单构建 纯函数） | ⏳ |

## WS4 用户前端（packages/platform-web/src/{main.tsx,app/**,features/user/**,api/**}）

**✅ 已交付（18:21 终验全绿）**：tsc 整包 0 错、vite build ✅（user/admin/auth 分 chunk）、biome 20 文件干净。外部实例产出（features/user 全套：home/workspace/{projection,timeline,composer,inspector,preview-tab,code-tab,releases-tab}、api/resources.ts、client.ts 非 JSON 容错、user.css 基础）按裁决验收为交付物；WS4 增量：main.tsx ConfigProvider(zhCN)+AntdApp、stage-bar.tsx（新）、markdown.tsx（新，零依赖流式安全）、404 回首页、文件变更折叠、模型选择器>1 才显示、预览停止按钮、名称可选输入、产品名"智搭"、右栏 40%。遗留（集成轮处理）：SendMessageResponseDto.turnId 本地 turn-hint、SSE 401 强制登出、GET /projects/:id/preview 可选端点、confirm boolean 语义已通报 WS2/WS3、antd chunk>500kB 可 manualChunks 优化、dist/ 副产物提交前清理。

| 任务 | 状态 |
|---|---|
| UserApp 路由：/ 首页（创建+项目卡片列表）、/p/:id 工作台 | ⏳ |
| 首页：妙搭式大输入框创建（prompt+模板缺省）、项目卡片（状态/打开/归档） | ⏳ |
| 工作台左栏：时间线（SSE+历史重放合并、消息增量、工具卡、文件变更、阶段、交互问答卡）、composer（发送/取消/模型选择器按设置显隐） | ⏳ |
| 工作台右栏 Tab：预览（iframe /preview/{id}/ + 启停 + 心跳 + 设备宽度）、代码（文件树+只读查看）、发布（版本列表/发布/回滚/下线/公开地址） | ⏳ |
| 离线冒烟：vite build + tsc 通过 | ⏳ |

## WS5 管理台前端（packages/platform-web/src/features/admin/**）

**✅ 已交付（17:5x，验证全绿）**：11 文件 2899 行（外部产出为基础+增量合并）；`tsc --noEmit` 整包 0 错、`vite build` 成功（admin 懒加载 chunk 355KB/gzip 106KB）、biome 0 错。8 区齐全（概览/用户/供应商与模型/模板/设置/发布/审计/用量）。仲裁项已落实（token-usage 双参数、并发 1-16）。端点依赖表已转 WS2 对齐（models 超集 DTO、releases join+state、createdBy=username、:test {ok,message}、audits actorName、disable 取消排队 turn、不能停用自己）。遗留：AdminModelDto 待集成后收敛回 shared；Drawer vs Modal 取 repo 规范（Drawer）。

| 任务 | 状态 |
|---|---|
| AdminApp：侧边导航 + 路由（/admin 下 8 区） | ✅ |
| 概览（OverviewDto 卡片+队列/并发） | ✅ |
| 用户（列表/建号/角色/重置密码/启停） | ✅ |
| 供应商+模型（CRUD/启停/test/set-default/apiKey mask 不回显） | ✅ |
| 模板（CRUD/启停/系统提示词+脚手架提示词编辑） | ✅ |
| 平台设置（白名单键表单） | ✅ |
| 发布管理 + 审计（筛选） + Token 用量（按模型/用户聚合表） | ✅ |
| 离线冒烟：vite build + tsc 通过 | ✅ |
