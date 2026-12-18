# NexBuild（智搭）功能与技术设计报告

## 第一部分：当前功能

### 1.1 平台功能总览

**图 1：NexBuild 当前功能总览。**从上到下：使用入口（项目所有者/登录用户、匿名应用访问者、平台管理员）、开发闭环、交付闭环。当前平台角色只有 user/admin，没有项目成员角色模型；市场浏览与项目操作仍须符合各自登录和授权规则。主流程 `F1 → F2 → F3 → F4 → F5`；`F3 → F2` 继续修改，`F5 → F1` 复刻创建新项目；F6 治理支撑两个闭环，不插入主流程。

<img src="E:\code\nexbuild\docs\report\nexbuild功能设计与后续规划.assets\功能总览图-1791969922200-8.png" alt="功能总览图"  />

### 1.2 F1：项目与工作区

| 当前功能 | 操作与结果 | 边界 |
| --- | --- | --- |
| 项目管理 | 创建（`POST /projects`，幂等必需）；重命名（PATCH，同步会话标题并写 `conversation.renamed`）；软归档（DELETE，活跃轮 409）；物理删除（`/purge`：终态化轮次、下线 release、`desiredState=deleted`、等容器移除 15s/500ms 轮询、级联删库、尽力删目录，不可恢复） | 项目列表无搜索、无分页参数暴露给普通用户；归档项目不可恢复入口（需直接改库） |
| 工作区初始化 | 创建时选模板；Worker 首轮把骨架从包内 `skeletons/{key}/` 播种到空工作区（仅当无 frontend/backend/index.html/package.json 标记），模板缺 `skeleton_key` 则从零生成 | 同项目所有会话共享同一工作区目录；模板版本没有固定到项目 |
| 会话副本 | `/copy`：活跃轮 409；深拷贝 user/assistant 消息、图片/文件行（id 重映射）、事件（payload 重写 messageId），新序列空间从 1 起 | `engineSessionRef` 清空；副本共享代码，不是代码分支 |
| 应用复刻 | `/fork`：授权 = owner 或（public 且有 active release，否则 404）；源码快照优先取上架版本的 `sourceSnapshotId`，无则项目最新一份；建 shell 项目 + 异步 `addSnapshotRestore(crossProjectSeed=true)` 只填空工作区，失败不影响 fork（首轮兜底载入） | 不复制应用 `/data`；复刻的是代码不是运行数据 |
| 源码导出 | `/export`：owner/admin + 审计，签 5 分钟 HMAC token；`/export/download` 仅由 token 鉴权（ZIP 流式返回，store 方法、CRC-32、条目 ≤10000、总大小 ≤4GiB 无 zip64） | 导出扫描的是下载时的工作区，不是固定 Release；排除 `node_modules/.git/.sessions/.pi-agent/.pi-home/dist` 与根文件 `AGENTS.md/.npmrc/.mcp.json` |

slug 由名称转换结果加 8 位随机后缀组成，冲突最多重试 5 次；非 ASCII 名称的基础部分可能退化为 `app`。工作区目录为 `workspaces/{sha256(projectId)[0:24]}`。Worker 在根目录写 `AGENTS.md` 与 `.mcp.json`，在 `.pi-agent/` 写 `models.json`。后两种配置尝试按 0600 写入并补 chmod，但 chmod 失败会被忽略；`AGENTS.md` 未指定相同权限，不能把工作区描述为统一 0600。

### 1.3 F2：会话与生成

| 当前功能 | 操作与结果 | 边界 |
| --- | --- | --- |
| 首轮及后续生成 | 单事务写：`nb_events(message.created)` → `nb_messages` → 附件行 → `nb_turns(state=queued)` → `turn.queued`/`run.state.changed` 事件 → 会话 status=queued；提交后先 PUBLISH 3 条通知再 BullMQ `addGeneration(jobId=turnId)`，两步均尽力而为 | 202 只表示已受理；通知/入队失败不回滚数据库，由孤儿扫描（queued 超 90 秒且队列无 job）重投；队列 attempts=1 不自动重试 |
| 生成中指导 | 三分支：`waiting_user` → 409 先答交互卡；`running` → 单事务写消息（turnId 挂当前轮、不建新轮），提交后 `lpush nb:steer:{turnId}`（TTL 3600s）+ 202；空闲 → 完整入队新轮 202 | steer 仅文字（附件被前端清空并警告）；Redis 投递失败仅记日志仍返回 202；无持久化送达确认 |
| 交互卡 | 仅 title 带 `[nb-ask]` 前缀的引擎弹窗升级为真实交互（select/confirm/input）；其余技术确认自动批准不建行；应答条件更新 `WHERE state='pending'` 防竞态，写事件 + PUBLISH `nb:interaction:{id}` | 取消/停机时交互置 expired 且必须回复引擎 cancelledUiReply（否则 pi 停在弹窗上）；等待 = pub/sub 订阅 + 3s 行轮询兜底 |
| 模型选择 | `select-model`：忙态写 `pendingModelId`（下一轮生效），空闲直接切 `activeModelId`；模型解析优先级 pending → active → isDefault → 第一个 enabled | 无项目级模型策略、无价格版本；`user_model_selection_enabled=false` 时用户只见默认模型 |
| 附件 | 图片 ≤4 张（png/jpeg/webp/gif，raw base64 ≤6,000,000 字符 ≈4.5MB）；文档 ≤4 份（txt/md/docx，单份 ≤11,000,000 字符 ≈8MB，服务端入队前抽取纯文本）；消息路由 bodyLimit 32MB | 附件随首轮 prompt 提交（按 id 升序）；续轮只发裸用户消息 + 上轮残留 steer；附件是生成上下文不是素材库 |
| 停止与取消 | `POST /turns/:id/cancel`：写 `nb:cancel:{turnId}`（TTL 3600s）；仍 queued 则原子终态化并写事件；running 由 Worker 每 2s 轮询取消标志，命中后取消全部等待交互 + `session.abort()`（上限 15s） | 停止不撤销已写入的文件；取消标志在安全点生效，不是立即中断 |
| 孤儿恢复 | 双扫描：running/waiting_user 且 Redis lease 不存在；queued 超 90 秒且队列无 job。恢复预算 2 次（Redis 计数 TTL 48h）；每次 sweep 锁 `nb:turnsweep:{turnId}` SET NX EX 45 防多副本重复 | 恢复重入队 jobId=`recovery-{turnId}-{attempt}`；重入队前 pending 交互置 expired |
| 会话记录 | 切换、归档（幂等 no-op）/恢复（未归档 409）、SSE 事件回放；复制会话 | 归档分支服务端拒绝新消息 |

**图 2：Turn 持久状态与生成内部门。**上方只画数据库中的 Turn 状态；下方把引擎收尾、静态契约和构建修复画成内部质量门。只有最终结果改变 Turn 状态，`build_gate=repairing` 本身不是 Turn 状态。

![turn](E:\code\nexbuild\docs\report\nexbuild功能设计与后续规划.assets\turn.png)

生成中的内部门：idle watchdog（30 分钟无事件 abort，30s 后仍未 settle 强制 stop）；NO_OUTPUT 只对带骨架指令的首轮触发，原始轮加两次 nudge 后仍零文件写入即失败；任意轮次零文件写入且零可见文本则以 EMPTY_RUN 失败。其余结果先经过静态契约校验（检查根目录、`frontend/`、`web/` 的 `index.html` 与本地引用；构建型项目无静态根时跳过，缺文件则 `VALIDATION` 失败），再进入构建门。构建门默认开启，等待依赖预装完成；根级 `index.html` 存在时按纯静态项目跳过，否则在 `frontend/`、根目录中选首个具有非空 `scripts.build` 的 `package.json`；`npm run build` 超时默认 8 分钟、每秒检查取消/停机，失败追加一次修复提示后重跑，仍失败以 `BUILD` 结束。Worker 关闭时不强制写失败终态，交由孤儿恢复。

生成期引导细节：steer 队列每 2s 轮询 `LRANGE` 整取后 DEL，反转回提交顺序逐条 `client.steer()`；轮末未消费的 steer 搬到 `guidancePendingKey(conversationId)`（TTL 3600s），由下一轮 prompt 拼接消费。模型凭据物化：`.pi-agent/models.json` 每轮重写（解密 key 内联、0600），所选模型 key 解密失败即 TurnFailure；引擎子进程 env 先剔除敏感键（DATABASE_URL/JWT_SECRET 等）再注入 HOME=工作区内 `.pi-home`、`PI_OFFLINE=1`。

### 1.4 F3：预览、检查与代码数据

| 当前功能 | 操作与结果 | 边界 |
| --- | --- | --- |
| 实时预览 | `POST /projects/:id/preview`（幂等必需）：建 `nb_previews(starting)` 行 + 入队 `nb:preview`；Worker 端口分配（PortAllocator 进程内保留集防双绑）→ 依赖安装（npm install 15 分钟预算，仅缺 node_modules 时）→ 静态/vite 启动（vite strictPort、base 相对 "./"）→ probeReady（前端 45s/750ms，HTTP<500 即就绪；后端 60s，/health/live→/ 回退）→ 条件写 ready | ready 是"前端可访问"，不是业务健康结论；入队失败 502 UPSTREAM；starting 超 5 分钟未在本进程 → failed |
| 预览复用 | 同来源、ready 且 `last_heartbeat_at` 不超过 90 秒（客户端心跳 20s，90s = 4+ 拍无观众）→ 幂等返回该行；心跳过期的僵尸行条件重置 starting 并重新入队 | 复用判定是"活跃观众"判断，不是主动健康探测 |
| 历史预览 | `snapshotId` 非空 → 解包到 `snapshotsDir/.extract/{snapshotId}`（非空即复用；tar 不在本节点先拉取；staging + rename 原子落位） | 历史预览的 vite 配置独立存放（防共享缓存被覆盖） |
| 后端热重启 | 仅实时预览且 apiPort 未变：杀旧子进程（SIGTERM→5s grace→SIGKILL）→ 重检 backend 布局 → 同端口重拉 → 健康门；失败不拆预览，下次触发重试。协调器：backend/ 写入 debounce 2s、轮终触发冷却 5s | 快照预览不参与热重启 |
| 浏览器检查 | ready 后 Playwright 无头 Chromium（launch 15s/goto 30s/mount 15s 轮询/API settle 3s）；判定：console error、未捕获异常、资源加载失败（favicon 与 ERR_ABORTED 忽略）、主文档 ≥400、根节点未挂载、全栈 /api/ 5xx；结果写 smokeStatus（passed/failed/skipped） | smoke 结果仅展示，不改 ready 态；Chromium 缺失自动 skipped |
| 应用侧错误收集 | iframe postMessage shim 上报（校验 event.source），四类 error/elerr/reject/http；前端保留 8 条，每 4 秒或页面隐藏时以 ≤10 条一批回传 `client-errors`；无幂等层，成功入队返回 202 | 当前入队失败返回 502，且仍执行 owner 与输入校验；浏览器错误用于诊断，不替代服务端观测 |
| 代码查看 | 只读文件树（扁平、上限 10000 条、排除目录整枝跳过、symlink 列出不跟随）；单文件 UTF-8 上限 1MB（超出 truncated）；预览日志尾随（每文件 1MB） | 无在线编辑器、终端或通用 shell |
| 工作区数据查看 | 扫描 `data/**`、`backend/**` 限扩展名、根目录顶层 json/sqlite/csv；上限 200 文件、内容 512KB；SQLite 只读打开（>64MB 拒绝），表清单 + DDL + 分页（limit ≤200 默认 50），跑在 worker 线程（并发 2、单次 15s 超时→504） | 无完整 CRUD 或 SQL 编辑；虚拟表 COUNT 失败回 null |
| 代码快照与恢复 | 轮末本进程 finalizer 打包版本 tar、登记 `nb_code_snapshots`、可选上传、保留最新 10 条及更旧被 Preview/Release 引用的版本；恢复前先打 undo，undo 失败直接中止 | 快照可晚于 Turn 终态；restore 仅尽力暂移 `backend/data`，park/unpark 失败仍可能继续，根 `data` 不受该保护；undo 也排除 `backend/data`，不能替代数据备份 |

数据源双路：deployment 存在且 `desiredState=online` 且有容器名 → 走 Deployer 内部 API 读发布数据卷；否则读 workspace（远端节点经 `forwardWorkspaceRead` 转发）。

预览安全：iframe `sandbox` 不含 `allow-same-origin`（opaque 沙箱，生成代码触不到平台 localStorage/cookies，由代理注入内存 shim 兜底）；代理剥离上游 Set-Cookie，仅透传应用自身 Authorization；previewId 即能力 token。

配额：每用户活跃预览（starting/ready）默认 2 → 429；【工作区改动】新增全平台总上限 `max_active_previews_total`（0=不限制，仅建新行前检查）；429 时前端提供"我的预览"抽屉逐行停止释放配额。空闲 30 分钟回收；端口段默认 4100—4199，【工作区改动】管理台可调且节点 env 优先。

### 1.5 F4：发布、部署与业务数据

| 当前功能 | 操作与结果 | 边界 |
| --- | --- | --- |
| Release 构建 | 创建（幂等必需；活跃轮 409；默认版本 `r{seq}`；可见性快照 = body 优先否则继承项目）→ 写 `release.started` → BullMQ `nb:publish(jobId=releaseId)`；Worker：入口先等 finalizer → 冻结源码 `source.tar.gz`（sha256 写 `sourceDigest`）→ 前端（路由迁移 BrowserRouter→HashRouter、`npm run build` 20 分钟、拷 dist 到 static/）→ 后端（拷 backend/ 到 server/、`npm install --omit=dev`）→ 依赖复用（同项目低 seq 且 package-lock 字节一致 → `cp -al` 硬链接）→ manifest → 条件写 `pending_review` + buildLog（64KB 尾截断） | 实时工作区不是全过程冻结输入（先冻结但构建中轮可继续写）；构建源 tar 不在本节点先从对象存储拉取 |
| 审核 | `POST /admin/releases/:id/review`（幂等必需；仅 pending_review 可审）：reject → rejected + 审核人/原因 + `release.failed` 事件；approve → 条件事务激活（pending_review→active、旧 active→superseded、项目→published）→ 失效 slug 缓存 → docker 模式走 Release→Deployment 桥 | 构建成功不自动上线；激活不等于部署完成 |
| 部署 | 桥接（仅 docker 模式）：激活或回滚后写 `upsertControlPlane(desiredState=online)`，再投递 DeploymentJob；入队失败写 `last_error`。部署命令先查幂等操作，再检查在途 409、解析 Release；online 动作必要时激活版本，随后建部署行、写意图与 operation 并入队 | API 对 `restart/backup` 保持 desired 不变，Deployer 的同名映射却将两者写为 online，命令语义尚未统一；审核、部署写入、入队和容器启动分步执行 |
| 容器执行 | Deployer 在 deploymentId 的 KeyedLock 内认领节点，非本节点命令转发定向队列；过期 Release 命令按 skipped:superseded 结束。准备镜像后复用同版本 running 容器或创建 `nb-app-{slug}-r{seq}`；每 2 秒 inspect，等待健康预算默认 90 秒。新建路径检查 running 且非 unhealthy 后立即退役旧版本 | 当前超时仍为 starting 或没有健康探针（none）也可能继续；这不是严格 readiness 门。新旧容器启动期间可能同时挂载同项目 `/data`，尚无单写者切换协议。容器使用 node 用户、只读根 fs、CapDrop ALL、no-new-privileges、512MB/0.5 CPU；平台密钥从 env 剥离，`DATA_DIR=/data` 固定 |
| 运行管理 | 下线（仅 active；release→offline、项目指针清空）、重启（容器存在则重建而非 docker restart，因 Docker POST /restart 不改容器 id 不可观测）、重新部署、回滚（目标须 superseded/offline 且有 artifact；条件事务切换指针 + 桥接上线） | 回滚切换现有制品，不改变工作区或 `/data` |
| 观测 | Deployer 是 `observed_*/container_*/health` 唯一写者（刻意不写 rowVersion，留给 API）；四处更新时机：命令成功/失败、协调器每轮、修复后；drift 定义 = desiredState=online 且 observedState≠running（首发布 90s 宽限不闪红） | health 来自 Docker healthcheck（`/health/live`，15s 间隔）；`/health/ready`（后端 TCP）由运行时镜像进程驱动，不在容器 healthcheck 里 |
| 应用业务数据 | 项目发布版本共享容器 `/data`（宿主 `apps/{sha256(projectId)[0:16]}` bind mount）；管理台部署抽屉可查看资源清单/日志（tail 200）/数据卷文件与 SQLite；备份 = Docker archive API 流式 tar.gz 到 `releases/.backups/{projectHash16}/{时间戳}.tar.gz`（120s 超时，`hot:true` 记录） | 热备份不静默应用——流式期间 SQLite WAL/JSON 写可能不含在内；无备份索引页、校验、恢复流程 |

**图 3：Release 状态与 Deployment 控制回路。**Release 记录构建、审核与活动版本指针；Deployment 分别保存期望状态、容器实测和健康结果。`active` 通过桥接发出上线意图，容器是否已运行仍需从 Docker 观测。

```mermaid
flowchart TB
    subgraph RELEASE[Release 状态机]
        direction LR
        B[building] -->|构建成功| P[pending_review]
        B -->|构建失败| F[failed]
        P -->|审核驳回| R[rejected]
        P -->|审核批准| A[active]
        A -->|其他版本激活| S[superseded]
        S -->|回滚：已有制品| A
        A -->|下线| OFF[offline]
        OFF -->|回滚：已有制品| A
    end
    subgraph DEPLOY[Deployment 控制与观测]
        direction LR
        DES[API写入期望<br/>online / offline / deleted]
        EXEC[Deployer执行与协调]
        DOCKER[Docker容器实测]
        OBS[Deployer写回观测<br/>observed_state / observed_release_id<br/>container / health]
        DES -->|读取当前意图| EXEC
        EXEC -->|镜像与容器操作| DOCKER
        DOCKER -->|inspect与healthcheck| OBS
        OBS -.->|下一轮比较期望与实测| EXEC
    end
    A -.->|激活或回滚后桥接上线| DES
    OFF -.->|下线后桥接停机| DES
```

例如，R2 审核通过后会立即成为 `active`，R1 变为 `superseded`；此时 Deployer 可能仍在准备 R2，部署观测也可能仍指向 R1。回滚 R1 是把已有制品重新设为 `active` 并桥接部署，不修改工作区或业务数据。

`desired=online` 是控制面意图（API 写）；`observed=running` 是容器实测（Deployer 写，含 90s 首发布宽限）；`health=healthy` 是 `/health/live` 探针结果（Docker healthcheck 15s 间隔）；`/health/ready` 后端 TCP 检查在运行时镜像进程内，进程存活不能替代 readiness。Deployer 是 `observed_*/container_*/health` 唯一写者且刻意不写 `rowVersion`（留给 API）；重启操作记录 `restartCount`，协调器永不重置它。

部署观测与修复矩阵（协调器 30s 一轮，leader 租约下）：容器缺失/存储不匹配 → deploy；运行旧版本 → deploy(release-changed)；running 但脱离 runtime 网络 → attach-network（重接入保容器 id 与数据）；created/exited/paused → start；dead/removing → deploy；offline 却 running → stop；desired=deleted → remove；unhealthy 仅报 drift 无动作（不自动重启不健康容器）。修复退避：同一签名连续失败 5 次后降为每 10 分钟一次；控制面改意图（签名变化）立即重试。

### 1.6 F5：应用访问与复用

| 当前功能 | 操作与结果 | 边界 |
| --- | --- | --- |
| 公开判定 | 项目 visibility 为 `public` 或 active Release visibility 为 `public` 时放行；若项目 visibility 不是 `private`，也按公开放行 | 项目与 Release 可见性独立；未知项目值会放行，未知 Release 值本身不会单独放行私有项目；改项目私有不一定撤销公开 Release |
| 私有访问 | `?nb_access=` 优先于 `nb_app_access` cookie；HMAC-SHA256 token（slug/userId/exp，15 分钟）；每请求重验签名、过期、slug、用户存在且 active，以及当前 owner/admin 关系 | 验证的是签发者身份链，不是链接访问者本人；cookie `Path=/`（前缀无关取舍），同域多应用共用一个 cookie 名 |
| 应用代理 | docker 模式按部署行代理到容器；远端 `node_id` 转发到归属节点 API；`offline/deleted` 或容器不可用返回 503 APP_OFFLINE | 只剥离已验证为 NexBuild 平台 JWT 的 Authorization，其他 Authorization 与 Cookie 原样转发以支持应用自身会话；超时 60s；无 WebSocket Upgrade |
| process 模式回退 | 无部署行时走产物路径：static/ 解析（精确→index→SPA fallback）未命中代理 `{workerHost}:{runtimePort}` | process 是显式回退模式（RUNTIME_MODE），默认 docker |
| 市场与复刻 | `/gallery`（gallery_enabled=false 回 []，非 403）；复刻 = forkProject（源码来自上架版本冻结快照） | 复刻不复制业务 `/data` |
| slug 与用量 | 裸 slug 301 重定向；slug 缓存 TTL 2s/上限 10000，变更失效本地缓存。请求通过应用查找和访问授权后才关联 project：此后 `<400` 计请求与延迟，`5xx` 计请求与错误（含 APP_OFFLINE 503），`4xx` 不计；缓冲 30s 后落库 | 未找到应用、私有授权失败、裸 slug 重定向未关联 project，不进入应用用量；其他副本的 Release 指针缓存最多滞后 2s |

### 1.7 F6：管理与运营

| 当前功能 | 操作与结果 | 边界 |
| --- | --- | --- |
| 用户 | CRUD + 启停 + 角色 + 密码重置（重哈希）；**禁止自降权与自禁用（403）**；禁用联动 revokeUserTurns：全部活跃轮设取消标志 + queued 轮直接终态化 | 只有 user/admin 两种平台角色；无组织或项目成员 |
| 供应商与模型 | Provider CRUD + 测试连通（解密 key 后发 1-token 请求，结果恒 200 {ok,message}）；api_key AES-256-GCM 加密（优先非空 `NB_ENCRYPTION_SECRET`，否则回退 `JWT_SECRET`，再经 HKDF 派生），DTO 只回掩码（前 3 后 4）；模型 CRUD + set-default（事务内互斥）+ 测试；同 provider 下 modelId 查重 | 无项目级模型/MCP 授权；provider 有模型时删除 409 |
| MCP 服务 | stdio（command/args/env JSON）与 http/sse（url/headers JSON）；env 与 headers 逐值 AES-256-GCM 加密，DTO 只回键数；测试为可达性探测，stdio spawn 成功即 ok（超时 10s） | Worker 每轮在工作区根写明文 `.mcp.json`，尝试 0600 与 chmod；当前代码/迁移快照及发布源码 tar 的排除表未排除此根文件，ZIP 排除它；归档凭据边界需统一 |
| 模板与设置 | 模板内容变更 version+1（worker 每轮重读）；被引用模板只能禁用（409 附 projectCount）；设置 18 键（【工作区改动】新增 max_active_previews_total 0-10000、四个端口键 1024-65535），跨键校验（端口段有序且不重叠）；保存 → upsert → 失效本地缓存 → PUBLISH `nb:settings`（其他副本订阅失效，5s TTL 兜底） | 各键生效路径不同：5s 缓存/即时广播/分钟级扫描/下一轮生效；种子 onConflictDoNothing，已有安装不被覆盖 |
| 审核与运行 | 发布审核（默认过滤 pending_review，列含 latestSmoke 冒烟列）；部署管理（服务端分页 + 五重筛选 + 10s 自动刷新；行内动作按 actionAvailability 禁用并给原因）；部署抽屉（资源清单/日志/操作记录 Timeline） | “审核通过”“容器运行”“业务可用”三层状态在页面上分开显示但未统一命名 |
| 用量与洞察 | Token 用量（日/周/月窗口 + 按模型/用户/项目聚合；命中率 = cacheRead/(cacheRead+input)）；洞察（漏斗 created→previewed→published→visited + 每日趋势 + Top 8 应用 + 告警：failed_runtime critical / drifted_deployment warning / high_error_rate 窗口 ≥20 请求且错误率超阈值） | costEstimate 微单位无价格版本；告警仅覆盖三类，无分派与恢复通知 |
| Prometheus | `/metrics`（root 级、无鉴权、仅内部网络可达）：HTTP 请求计数/时长直方图、限流命中、SSE 连接、pg pool、队列深度（failed 集即 DLQ 保留 7 天）、构建信息、进程指标 | 根路由未认证，靠网络边界保护 |

## 第二部分：当前技术架构

### 2.1 技术总架构

**图 4：NexBuild 当前技术总架构。**从上到下：访问层 → 状态与调度层 → 开发执行面 / 发布运行面 → 文件与外部依赖。API 不持 Docker Socket：管理运维和已发布数据通过 Deployer 的只读内部 API 同步读取；Worker 从工作区或快照构建 Release 制品并写入本地 `releases`，Deployer 再读取制品。实线表示同步调用或文件/数据库读写，虚线表示队列/通知；对象存储只负责可选的快照与跨节点制品交接。

![技术架构图](E:\code\nexbuild\docs\report\nexbuild功能设计与后续规划.assets\技术架构图-1791971715505-11.png)

| 组件 | 职责 | 运行边界 |
| --- | --- | --- |
| `platform-web` | React 19 + antd + HashRouter；登录、首页、工作台（三栏 + Inspector 四页签）、发布页、管理台 | JWT 存 localStorage，前端不是授权层；hash 路由使部署前缀无关 |
| `platform-server` | Fastify（bodyLimit 4MB/消息路由 32MB）；JWT/owner/admin 鉴权链、SSE、任务生产、应用/预览代理、文件与数据查询、管理路由 | 不执行长生成任务，不持 Docker Socket；启动 fail-fast（pg/redis/migrations/seed） |
| `platform-worker` | 生成执行（pi RPC 子进程）、开发预览（vite/静态子进程）、Release 构建、代码快照与恢复 | 生成引擎与预览是子进程（detached 进程组）； nb:snapshot 并发必须 1（restore 会 wipe 工作区） |
| `platform-deployer` | 镜像/容器生命周期、节点部署队列、30s 协调器、只读内部 API（:8090）、热备份 | 唯一 Docker Socket 持有者；启动降权（root → setgid/setuid 1000）；协调器有 leader 租约（同一 daemon 双实例会把对方容器当孤儿删掉，这是租约存在的根因） |
| PostgreSQL | 23 张表：用户、项目、会话、消息、图片/文档附件、事件、Turn、交互、Provider、模型、模板、设置、Release、Preview、代码快照、部署节点、部署、操作、MCP、应用/Token 用量、审计 | 业务事实源；任务携带 id、动作与必要参数，消费者重新读取业务事实 |
| Redis | 5 类 BullMQ 队列（generation/preview/publish/deploy/snapshot）、Pub/Sub（事件通知/设置变更/交互应答）、锁与租约（工作区锁 900s/turn lease 120s）、取消标志、幂等键、限流 | 不保存事件正文；`maxRetriesPerRequest: 3`、`enableOfflineQueue: false`（故障期请求立即 5xx 而非堆积） |
| 本地目录 | 工作区、代码快照、Release 制品、`/data`、npm 缓存、心跳文件 | 对象存储（S3 兼容）可选：发布制品中转、工作区快照中转、代码快照版本化；未配置则单机路径不变 |

### 2.2 部署拓扑、网络与多机能力

**默认单机网络与挂载。**Compose 常驻 web、api、worker、deployer、postgres、redis；`permissions` 与 `app-runtime` 是一次性初始化服务。默认 `RUNTIME_MODE=docker`，`process` 是显式回退。

| 网络 | 成员 | 行为 |
| --- | --- | --- |
| `nexbuild_edge` | web | 宿主入口 :3100（唯一入口） |
| `nexbuild_internal` | web、api、worker、deployer、postgres、redis | `internal: true`（无出网），172.31.240.0/24 |
| `nexbuild_runtime` | api、deployer、应用容器 | 普通 bridge，172.31.241.0/24；应用容器无宿主端口映射（PortBindings 空），api 按容器名 DNS 反代；应用默认可出网，无项目级隔离 |
| `nexbuild_egress` | api、worker、deployer | 普通 bridge，172.31.242.0/24（弥补 internal 无出网） |

宿主挂载：`workspaces`（API/Worker 读写、Deployer 只读）、`releases`（API/Worker/Deployer，含 `.backups`）、`apps`（项目 `/data`）、`pgdata`/`redisdata`、`npm-cache`；Docker Socket 仅挂 Deployer。

**多机编排。**`deploy/ha`：控制面 lb + api 副本、每节点 worker/deployer、共享 PostgreSQL/Redis、可选对象存储与镜像 registry，单机 Compose 保持不变。api 副本可无状态扩容（JWT 无会话表、限流/幂等/取消全在 Redis、SSE 回源 Postgres）；worker 不能多副本只能多节点（绑本地工作区与端口段）。

**图 5：多机部署的服务关系。**工作节点内部使用本机 Docker bridge；跨节点访问分三路：预览直拨记录中的 Worker 地址，应用/工作区读取转发到节点 API，资源/日志/发布数据直拨节点 Deployer。实线为 HTTP 或文件读写，虚线为队列任务；对象存储负责快照与制品交接，不替代本地工作区或 `/data`。

```mermaid
flowchart TB
    USER[浏览器] --> LB[入口负载均衡]
    LB --> CTRL[控制面 API 副本]
    CTRL -->|业务状态 / 节点归属| PG[(共享 PostgreSQL)]
    CTRL -.->|任务生产 / 事件通知| REDIS[(共享 Redis / BullMQ)]
    subgraph NODE[工作节点 × N：唯一nodeId / 本机Docker网络]
        direction TB
        NAPI[节点 API]
        W[Worker]
        P[开发预览进程]
        D[Deployer]
        APP[发布应用容器]
        LOCAL[(本地工作区 / 制品 / 应用数据)]
        W -->|启动与回收| P
        W -->|工作区与制品读写| LOCAL
        NAPI -->|源码与开发数据读取| LOCAL
        NAPI -->|本机容器名代理| APP
        D -->|Docker Engine管理| APP
        D -->|读取制品| LOCAL
        APP -->|挂载项目data目录| LOCAL
    end
    CTRL -->|应用 / 工作区：node.api_url| NAPI
    CTRL -->|预览：preview.worker_host与端口| P
    CTRL -->|资源 / 日志 / 发布数据：node.deployer_url| D
    REDIS -.->|生成 / 构建 / 预览任务| W
    REDIS -.->|部署任务：intake或节点队列| D
    W -->|事件 / 项目与预览归属| PG
    D -->|部署观测 / 节点心跳| PG
    OBJ[(共享对象存储)]
    W -->|上传与恢复快照 / 上传制品| OBJ
    OBJ -->|跨节点制品下载| D
```

跨节点路由三处：`/apps` 二跳（控制面 api 从 `nb_deploy_nodes` 找目标节点 api_url 转发，接收方在本机 runtime 网按容器名解析）；workspace 读取转发（文件树/数据浏览器/导出三处，`nb_projects.node_id` 指向别节点时原样转发含 Authorization，接收方重跑鉴权）；部署命令定向（restart/stop/remove/backup 必须回到持有容器的节点）。防环：`resolveNodeRoute` 在拥有方应答 local 直拨容器名，不再转发。多机前提：先建对象存储 bucket，再加节点——`NB_OBJECT_STORE_ENDPOINT`/`BUCKET` 任一为空时两边都退回本地 `RELEASES_DIR`，多机表现为"发布在非发布节点上永远构建不出镜像"。

| 部署项 | 当前单机默认 | 现有 HA 方案 | 当前限制 |
| --- | --- | --- | --- |
| API | 与 web/api 单栈 | 控制面无状态 API 副本；每节点另有转发 API | 控制面 LB、Postgres/Redis 本身的 HA 由外部提供 |
| Worker | 一实例，共享本机工作区与端口段 | 每节点一个 Worker，各自端口和本地盘 | 生成工作区为节点本地；迁移依赖对象存储归档 |
| Deployer | 一个实例控制本机 Docker（leader 租约防双协调器） | 每节点唯一节点身份，公共 intake 加节点定向队列 | 应用容器与 `/data` 固定在节点；节点失联不会自动迁移业务数据 |
| 对象存储 | 可选归档中转 | 多机跨节点 Release 制品交接的前提 | 不是实时共享工作区；上传失败不能保证其他节点可读 |
| 节点调度 | 默认节点身份 `default` | `nb_deploy_nodes`、30s 心跳（独立定时器）、capacity、draining 和节点队列 | status 列从不由心跳写入（stale 由读方推导），重启不会误清 draining |
| 预览归属 | 单 Worker、端口段固定 | claim 时盖 `nb_previews.node_id`，按节点清扫与定向投递【工作区改动】 | 节点心跳落后 5 分钟，其预览行被其他节点判死，需用户重新启动 |

### 2.3 代码、制品与运行数据

**图 6：源码、Release 制品与业务数据的独立生命周期。**Worker 从实时工作区或历史快照构建，Deployer 用构建产物制作镜像。`source.tar.gz` 留作源码留存与摘要计算，不是 Docker 镜像的构建输入；工作区恢复和 Release 回滚均不替换项目 `/data`。

```mermaid
flowchart TB
    subgraph SOURCE[开发源码：可变工作区与不可变版本]
        direction LR
        WS[可变工作区] -->|轮末归档| SNAP[代码快照]
        SNAP -->|解包| PREVIEW[历史预览目录]
        SNAP -->|恢复前先存undo| WS
    end
    subgraph RELEASE[发布产物：每Release一份]
        direction LR
        BUILD[Worker构建输入目录]
        FROZEN[source.tar.gz<br/>源码留存与sourceDigest]
        ART[static / server / manifest<br/>部署产物]
        BUILD -->|冻结源码| FROZEN
        BUILD -->|构建与复制| ART
    end
    subgraph DATAFLOW[运行与业务数据：每项目一份]
        direction LR
        APP[Release镜像与应用容器]
        DATA[(项目 /data)]
        BACKUP[本地热备份归档]
        APP -->|读写同项目数据| DATA
        DATA -->|Deployer热打包| BACKUP
    end
    WS -->|默认实时工作区输入| BUILD
    SNAP -->|指定快照则独立解包| BUILD
    ART -->|Deployer构建并运行| APP
```

| 对象 | 存储与边界 |
| --- | --- |
| 工作区 | `workspaces/{sha256(projectId)[0:24]}`；当前源码、`.sessions`（pi 会话 JSONL）、根目录 `AGENTS.md` 与 `.mcp.json`、`.pi-agent/models.json`、`.nb-project-deps`（依赖 golden 缓存，symlink 零拷贝）；敏感配置文件按 0600 创建，不能泛化到根目录所有文件 |
| 代码快照 | `workspaces/.nb-snapshots`；共用归档规则排除 node_modules/.git/.pi-agent/dist/build/backend/data，`.pi-home` 仅排除其 npm 与 cache 子目录；保留最新 10 条及更旧被 Preview/Release 引用的版本，可选对象存储中转 |
| Release 制品 | `releases/{project}/{seq}`：source.tar.gz（源码留存 + sourceDigest）、static/、server/、manifest.json、buildLog；上传构建产物时排除 `source.tar.gz`；多机时制品 tar 上传对象存储，由 Deployer 流式下载解包 |
| 应用 `/data` | `apps/{sha256(projectId)[0:16]}`；同项目各 Release 共用；容器内 `DATA_DIR=/data` 钉死 |
| 业务备份 | `releases/.backups/{projectHash16}/{时间戳}.tar.gz`；Docker archive API 流式 + gzip level 6；`hot:true`，当前无一致性校验及恢复流程 |

### 2.4 执行、状态与事务边界

#### Turn 受理与执行

**图 7：生成事务先提交，Worker 后执行。**双锁顺序：先工作区锁（TTL 900s，值=turnId，心跳续期 30s）再 turn lease（TTL 120s，值=随机 WORKER_ID）；工作区锁被占延迟 30s 重入队（例外：锁 value 是本 turnId 且 lease 已过期 = 同轮上次崩溃残留，直接接管）。

```mermaid
sequenceDiagram
    participant U as 工作台
    participant A as API
    participant DB as PostgreSQL
    participant Q as Redis / BullMQ
    participant W as Worker
    participant E as pi RPC
    U->>A: 提交消息与附件
    A->>A: 认证、owner、活跃轮配额、会话忙检查
    A->>DB: 单事务写事件行/消息/附件/queued Turn/会话状态
    Note over DB: 事件逐条分配sequence；首轮还包含conversation.created
    DB-->>A: commit
    A->>Q: PUBLISH已提交事件通知
    A->>Q: addGeneration(jobId=turnId)
    Note over A,Q: 两步分别尽力而为；失败不回滚DB，孤儿扫描补投
    A-->>U: 202已受理
    Q-->>W: 分配generation任务
    W->>Q: 先取得工作区锁，再取得turn lease
    W->>W: 等待在途finalizer；需要时恢复空工作区
    W->>W: 读取设置/模型并物化工作区配置
    W->>DB: 条件认领queued→running
    W->>Q: 立即检查取消标记
    W->>W: 需要时跨项目fork快照恢复或播种模板骨架
    W->>E: 首轮prompt（含附件）或恢复pi session
    loop 生成与用户交互
        E-->>W: RPC事件（delta聚合；message_end含usage）
        W->>DB: 逐事件独立事务分配sequence并追加事件
        DB-->>W: 事件事务commit
        W->>Q: PUBLISH conversationId + sequence
        W->>DB: 按事件类型另行更新消息与用量
        Note over W,DB: 事件事务不覆盖消息、用量和Turn全部写入
        W->>Q: 每2秒检查取消与steer
        Q-->>W: steer / cancel标记
        W->>E: 注入指导或abort
    end
    opt 轮末校验与构建门
        W->>W: 静态契约校验，再运行适用的build gate
        alt 构建失败且尚未修复
            W->>E: 追加一次构建修复提示并等待修复轮
            E-->>W: 修复轮结束
            W->>W: 重跑build gate
        end
    end
    W->>DB: 更新Turn终态与Conversation状态
    Note over W,DB: completed/failed → conversation idle；cancelled → conversation cancelled
    W->>DB: 另行追加turn终态事件并提交
    W->>Q: PUBLISH终态事件sequence通知
    opt 启用工作区迁移快照
        W->>W: 锁内完成迁移归档与对象存储交接
    end
    W->>W: 锁内注册代码版本finalizer；不等待其完成即释放双锁
    Note over W: finalizer是本进程Promise链；注册时可能已开始打包，不是Redis任务
    Note over W: 后续turn/preview/publish在首次工作区访问前等待本进程finalizer
```

提交后 Redis 通知或入队失败不回滚数据库；孤儿扫描（running 无 lease / queued 超 90 秒无 job）重投，预算 2 次。attempts=1 不自动重试（failed 集即 DLQ，保留 7 天，暴露到 /admin/overview 与 /metrics）。生成并发 = `max(1, min(WORKER_CONCURRENCY, generation_concurrency))`，是按副本封顶（N 副本仍会放大 in-flight 总量，平台级总量靠 api 配额门）。工作区锁被占延迟 30s 重入队；同轮崩溃残留（锁 value=本 turnId 且 lease 已过期）直接接管锁而非等 900s TTL。

#### SSE 事件流

**图 8：API 先订阅 Redis，再从 PostgreSQL 回放并追赶事件。**游标 = `Last-Event-ID` 头优先于 `?after=`；帧 id=sequence 支撑断线重连。

```mermaid
sequenceDiagram
    participant U as 浏览器
    participant A as API
    participant Q as Redis PubSub
    participant DB as PostgreSQL Events
    U->>A: SSE 连接（fetch 携带 Bearer + Last-Event-ID）
    A->>A: 容量检查（本副本 ≥5000 流则 429）
    A->>Q: 先订阅 nb:conv:{id}（后重放，mid-replay 通知由游标去重）
    A->>DB: 分页回放 sequence > cursor（每批 500 条）
    DB-->>A: 持久事件行
    A-->>U: 回放并推进 cursor（写 retry: 3000）
    Q-->>A: conversationId + 新 sequence
    A->>DB: 从当前 cursor 查询增量
    DB-->>A: 新事件
    A-->>U: 串行追捕（promise 链防交错）；15s 心跳帧
```

重放与通知凡 sequence ≤ cursor 的行跳过；pump 失败写 stream.error 并保持连接等客户端重连；断线三路清理（raw close/abort/error）。前端用 fetch 而非 EventSource（要带 Authorization），静默看门狗 45s 强制重连，退避 1s 起指数至 10s 封顶。

#### 预览启动与转发

**图 9：预览复用、重投与异步启动。**活跃观众心跳只决定是否复用；重置僵尸行、已有 `starting` 行和新建行都汇入同一启动队列。Worker 的进程探测、浏览器 smoke 与访问代理是三个独立环节。

```mermaid
sequenceDiagram
    participant U as 工作台
    participant A as API
    participant DB as PostgreSQL
    participant Q as Redis / BullMQ
    participant W as Worker
    participant P as 预览进程
    U->>A: 启动预览（幂等键，可选snapshotId）
    A->>DB: 校验owner、快照归属并查询活跃预览
    alt 同来源ready且心跳不超过90s
        A-->>U: 200返回现有预览
    else 需要启动或重投
        alt 切换来源
            A->>Q: 定向投递旧预览stop
            A->>DB: retire旧记录以释放配额
        else 同来源ready但心跳过期
            A->>DB: 条件重置ready→starting并清端口
        end
        opt 没有可用记录
            A->>DB: 检查配额并创建starting行
        end
        A->>Q: 投递start（新建、僵尸重置或starting重投）
        A-->>U: 202 starting；入队失败返回502
        Q-->>W: 分配启动任务
        W->>DB: 条件认领并写node_id / worker_host
        W->>W: 等待本地finalizer；读取工作区或解包快照
        W->>W: 分配端口；需要时安装依赖
        W->>P: 启动前端与可选后端进程
        W->>P: 主动探测HTTP就绪（前端45s / 后端60s）
        P-->>W: 就绪探测结果
        alt 进程启动与探测满足当前条件
            W->>DB: 条件写ready与端口
            W->>DB: 另行追加preview.ready事件
            W->>Q: 事件提交后PUBLISH sequence
            W->>W: 后台预热与Playwright smoke
            W->>DB: 独立写smokeStatus，不改ready
        else 启动失败
            W->>P: 清理已启动的子进程并释放端口
            W->>DB: 写failed与可读错误
        end
    end
    U->>A: /preview/:id/* HTTP / WebSocket
    A->>P: 按记录中的Worker地址与端口代理
    P-->>A: HTTP响应或Upgrade流
    A-->>U: 代理响应
```

生命周期迁移归 Worker：stop 路由 API 只入队不改状态。空闲回收（30 分钟无心跳，仅限本节点行）；starting 超 5 分钟不在本进程 → failed；【工作区改动】死节点 GC：节点心跳落后 5 分钟，其预览被任意存活 worker 判死。

预览代理安全细节：previewId 即能力 token（不可猜测）；响应头 `access-control-allow-origin: *`，跨源请求不依赖 Cookie，但访问受 previewId 不可猜测性约束，不等于通用授权；注入 storage shim（localStorage/sessionStorage/document.cookie 内存影子 + HTTP≥400/权限/capability postMessage 诊断）；仅透传应用自身 Authorization；响应体根绝对 URL 按文档语义改写为相对形式（前缀无关）。手写代理原因：@fastify/http-proxy 的 rewritePrefix 静态，无法按路由参数保留原始路径。

#### Release 审核与 Deployment

**图 10：发布构建、审核交接和周期协调。**上半是构建与审核的请求链；下半的部署命令和周期协调分别触发 Deployer，并不依赖审核请求持续存活。图中事件通知都在各自事件事务提交之后发送，Release 激活与 Deployment 桥接分步执行。

```mermaid
sequenceDiagram
    participant U as 创建者 / 管理员
    participant A as API
    participant DB as PostgreSQL
    participant Q as Redis / BullMQ
    participant W as Worker
    participant D as Deployer
    participant K as Docker Engine
    U->>A: 创建Release
    A->>DB: 事务创建building行
    DB-->>A: commit
    A->>DB: 另行追加release.started事件
    A->>Q: 事件提交后PUBLISH，再投递publish任务
    Q-->>W: 分配构建任务
    W->>W: 等finalizer；准备源码、冻结、构建static/server
    Note over W,Q: Worker进度事件也先写DB再通知；会再次发送release.started
    W->>DB: 记录digest并条件写pending_review或failed
    U->>A: 审核approve / reject
    alt reject
        A->>DB: 条件写rejected与审核信息
        A->>DB: 另行追加release.failed事件
        A->>Q: PUBLISH审核事件通知
    else approve
        A->>DB: 激活事务：新active、旧superseded、项目指针
        DB-->>A: commit
        alt docker模式
            A->>DB: best-effort写Deployment上线意图
            A->>Q: best-effort投递deploy任务
        else process模式且为node制品
            A->>Q: publish队列投递运行时控制
            Q-->>W: 启动process运行时
        end
        A->>DB: 另行追加release.succeeded事件与审计
        A->>Q: PUBLISH审核事件通知
        Note over A,U: 审核响应只表示激活与交接，不等待容器可用
    end
    opt docker模式收到部署命令
        Q-->>D: intake或节点定向任务
        D->>DB: 锁内读取当前意图、claim节点并记录operation
        alt 部署归属在其他节点
            D->>Q: 转发owner节点队列
            Q-->>D: 本节点不再执行容器操作
        else 本节点是owner
            D->>D: 检查过期release命令
            alt release意图已过期
                D->>DB: 记录skipped:superseded
            else 命令仍有效
                D->>K: 镜像准备、创建/复用容器并等待health
                K-->>D: 容器running及health结果
                Note over D,K: 新建路径仅拒绝非running或unhealthy；starting/none仍可继续
                opt 新建了不同Release的容器
                    D->>K: 退役被替代的旧容器
                end
                D->>DB: 写observed/health与operation结果
                D->>DB: 单独提交部署事件
                D->>Q: PUBLISH部署事件sequence
            end
        end
    end
    loop 独立周期协调：默认每30s
        D->>Q: 取得或续期本节点leader租约
        D->>DB: 读取全量计划；只观察/修复本节点归属
        D->>K: 枚举本机受管容器并inspect
        K-->>D: inventory与health
        D->>DB: 写当前观测与漂移事件
        opt 存在可安全修复动作且未退避
            D->>K: deploy / start / stop / remove / attach-network
            D->>DB: 写修复结果与新观测
        end
    end
```

Release 激活、Deployment 写入、队列投递、容器启动不是同一事务。部署命令的过期版本守卫：排队期间被回滚/新发布取代的 deploy 按 no-op 确认（skipped:superseded），不执行。协调器还承担路由收敛安全网：项目有活动版本而指针指向他处 → converge-release；项目无活动版本而 desired=online → converge-offline（同一 pass 内停容器）。

镜像与制品细节：基础镜像 `nexbuild-app-runtime:1` 是所有 release 镜像的 FROM（compose 可预构建，deployer 也可按需构建）；release 镜像引用 `nexbuild-app/{slug}:r{seq}`，labels 记录 project/release/release_seq；镜像存在即复用（配置 registry 先 pull 加速，失败落入构建，registry 是加速器不是硬依赖）；构建上下文上限 128MB（超出拒绝），构建超时 15 分钟；多机时 worker 把制品 tar 上传对象存储，deployer 流式下载解包（--no-same-owner，绝不整体缓冲——deployer 上限 1GB 内存）。

#### 权限检查

**图 11：受保护平台 API 的身份、路由幂等与资源授权。**登录等公开路由及应用/预览能力入口另见下方矩阵。认证先于幂等；admin 路由先检查角色；owner、状态和配额检查位于资源 handler 内。

```mermaid
flowchart TB
    R[受保护API请求] --> RATE[IP限流]
    RATE --> JWT[验证JWT签名 / iss / aud / 到期]
    JWT --> USER[数据库复验用户存在与启用状态]
    USER --> ROLE{admin路由?}
    ROLE -->|是| ADMIN[requireAdmin]
    ROLE -->|否| KEY{该路由要求幂等键?}
    ADMIN --> KEY
    KEY -->|必需但缺失| BAD[400拒绝]
    KEY -->|可选且未提供| OWNER[handler资源owner/admin检查]
    KEY -->|提供键| IDEM{Redis幂等claim与哈希}
    IDEM -->|同key同hash且缓存有效| CACHE[回放缓存响应]
    IDEM -->|不同hash或仍处理中| CONFLICT[409]
    IDEM -->|首次claim| OWNER
    OWNER --> RULE[输入 / 状态 / 配额检查]
    RULE --> EXEC[执行业务或投递任务]
    EXEC --> SEND[onSend缓存响应或释放claim]
    SEND --> RESP[返回响应]
    CACHE --> RESP
```

当前 key 为 `nb:idem:{header 原值}`，24 小时有效；请求哈希包括 method、去查询串的 path 和递归排序后的 JSON body，不含用户身份或 query。只有同 key 且同哈希才会回放已有缓存；不同哈希返回 409。同哈希仍处理中或缓存损坏也返回可重试 409。由于回放早于 handler 的资源授权，两个已认证用户发送同 key、同 method/path/body 时可能跨用户重放响应；admin 路由仍先通过角色检查。`onSend` 对 `<500`（含 4xx）缓存结果，对 `>=500` 释放 claim 与缓存以允许重试。

必需键覆盖项目创建/复刻/物理删除、消息和模型切换、Turn 取消、交互应答、预览启停、快照恢复、Release 创建/回滚/下线，以及管理员部署动作与审核等相关变更路由。其他 CRUD 可按路由选择提供，不能把幂等层画成所有 HTTP 请求的必经环节。密码使用 scrypt（N=16384/r=8/p=1）；供应商 API key 使用 AES-256-GCM，加密配置优先非空 `NB_ENCRYPTION_SECRET`，未设置时回退 `JWT_SECRET`，解密失败拒绝使用。

其他安全基线：Deployer 降权（root → setgid/setuid 1000，Docker Desktop 组 gid 为 0）；内部 API 可选 `x-nb-internal-token`（空=仅靠网络隔离）；引擎工具守卫（platform-ext）：写/read 路径必须留在工作区内，bash 命中 22 条黑名单规则即拦截（rm 根目录、mkfs、dd、shutdown、docker/kubectl、ssh、sudo、curl|sh、npm publish/login、git push、crontab 等）；node_modules 删除/重装被拦截（symlink 托管）；部署 env 拒绝列表（DATABASE_URL/REDIS_URL/JWT_SECRET/DOCKER_HOST/NB_INTERNAL_TOKEN 等 + 一切 NB_* 前缀）先剥离再注入 `NODE_ENV=production`、`PORT=3000`、`DATA_DIR=/data`（钉死，应用无法迁移）。

## 第三部分：功能扩展

### 3.1 扩展路线

F1—F6 编号与第一部分一致。图中按三列从左到右读取近期、中期、后续，同一功能域用实线连接；虚线只画跨域依赖。备份恢复、授权撤销等属于设计目标，尚不能按现状承诺。

**图 12：按功能域排列的近期、中期和后续扩展。**

```mermaid
flowchart LR
    subgraph NEAR[近期：完善现有闭环]
        F1N[F1 搜索、分页、归档恢复]
        F2N[F2 指导送达状态与每轮差异]
        F3N[F3 readiness、快照差异与恢复保护]
        F4N[F4 服务版本状态与一致性备份恢复]
        F5N[F5 统一分享入口与撤销]
        F6N[F6 操作阶段、真实错误率、费用聚合]
    end
    subgraph MID[中期：协作与受控扩展]
        F1M[F1 独立工作区分支]
        F2M[F2 模板版本与质量评估]
        F3M[F3 隔离预览与集成检查]
        F4M[F4 候选发布与失败保护]
        F5M[F5 项目角色与多环境访问]
        F6M[F6 成员成本与MCP审计]
    end
    subgraph LATER[后续：组织级能力]
        F1L[F1 项目模板资产化]
        F2L[F2 生成质量基线运营]
        F3L[F3 环境级预览与检查策略]
        F4L[F4 多环境晋级与审批]
        F5L[F5 Organization / SSO]
        F6L[F6 租户费用与运营策略]
    end
    F1N --> F1M --> F1L
    F2N --> F2M --> F2L
    F3N --> F3M --> F3L
    F4N --> F4M --> F4L
    F5N --> F5M --> F5L
    F6N --> F6M --> F6L
    F5M -.->|项目角色与环境隔离| F4L
    F5M -.->|环境访问策略| F3L
    F2M -.->|固定模板版本| F1L
```

近期把已有入口做成可判断、可恢复的闭环；中期需要独立数据模型和授权；后续组织/SSO/多环境依赖项目角色及环境隔离。

### 3.2 F1：项目与工作区

- **近期：**项目搜索、分页、归档恢复入口；明确会话副本与代码分支的产品语义。
- **中期：**独立工作区分支，记录 revision、父 revision 和合并基线。
- **验收：**归档恢复不丢快照/Release 引用；分支写入互不覆盖；冲突可定位共同祖先和变更文件。

### 3.3 F2：会话与生成

- **近期：**指导显示已受理、已注入、转入下一轮或失败（当前 steer 队列 TTL 3600s，超时未消费搬到 `guidancePendingKey` 由下一轮补消费，但无持久化状态）；每轮关联需求、指导、文件变更、构建检查和快照。
- **中期：**固定模板版本与受控评估集，比较可运行率、构建结果、修复次数、耗时和费用。
- **验收：**Redis 故障、Worker 重启及轮末竞态下指导有持久结果；RPC 确认只表示已送达；失败/取消轮次仍可追踪文件变化。

### 3.4 F3：预览、检查与代码数据

- **近期：**分别展示开发进程、浏览器 smoke、后端 readiness 三层状态；快照详情显示代码差异和数据影响。
- **中期：**按项目/环境隔离预览与集成检查；在线写代码或改数据之前先实现保护点、授权和审计。
- **验收：**skipped 不计通过；无 readiness 时不显示服务可用；撤销授权后 HTTP、资源及 WebSocket 请求都被拒绝。

### 3.5 F4：发布、部署与业务数据

- **近期：**统一展示构建、审核、上线意图（desired）、实际服务版本（observed）、health；备份列表、校验和下载（当前备份只有 `hot:true` 记录，无索引页）。
- **中期：**候选部署、readiness 门和旧服务保护；业务数据一致性备份与恢复演练。
- **验收：**候选失败不切服务指针；active 不冒充可服务；下线项目 backup 后仍 offline；完成 SQLite 一致性恢复演练。

### 3.6 F5：应用访问与复用

- **近期：**统一私有应用打开入口、cookie 作用域（当前 `Path=/` 多应用覆盖）、public 语义和分享撤销；补齐发布应用 WebSocket Upgrade 代理。
- **中期：**owner/editor/viewer/publisher 项目角色；授权覆盖页面、HTTP、WebSocket、预览和导出。
- **后续：**Organization/tenant、SSO、多环境访问与发布晋级。
- **验收：**跨租户对象不可读；撤销后现存连接与后续请求均失效；开发凭据和生产业务数据隔离。

### 3.7 F6：管理与运营

- **近期：**统一应用 HTTP status/latency 口径。当前通过查找和授权后才打项目标签，此后 `<400` 计请求及延迟、`5xx`（含 APP_OFFLINE 503）计错误、`4xx` 不计；增加入口错误、operation 阶段和价格版本，避免把应用用量当完整流量账本。
- **中期：**成员成本归属、MCP 授权审计、告警分派与恢复通知。
- **后续：**租户费用、组织级运营策略和基于实测的服务目标。
- **验收：**一个 correlationId 贯通请求、事件、operation 与日志；费用能追溯到模型价格版本。

## 第四部分：技术演进与实施

### 4.1 目标技术架构

目标保留当前 API、Worker、Deployer、PostgreSQL、Redis 和 Compose 边界，优先补事务投递、源码版本、候选部署、授权撤销和数据恢复协议；不以“拆微服务”或“上 Kubernetes”作为目标本身。

**图 13：目标技术架构。**保留现有 API、Worker、Deployer 分工，增加四项可靠性边界：同事务命令、固定构建输入、候选/服务指针和可恢复数据。授权评估覆盖控制与数据面，候选检查成功后才允许条件切换。

![未来部署](E:\code\nexbuild\docs\report\nexbuild功能设计与后续规划.assets\未来部署.png)

Outbox 与业务状态同事务，解决提交后进程退出导致命令未投递的窗口；commandId 与 revision 防止重复或旧意图执行。固定输入保证 sourceDigest 对应实际构建源码；候选容器先隔离验证再切换，`servedReleaseId` 只指向经验证的目标。备份和恢复独立记录，代码回滚与数据回退分别授权。

### 4.2 T1：可靠命令与指导投递

**图 14：Outbox 的事务受理、可靠投递和幂等执行。**`delivered` 只表示 Redis 接受任务，不表示消费者完成。Dispatcher 在投递确认后独立标记，消费者另记执行阶段与结果。

```mermaid
sequenceDiagram
    participant A as API
    participant DB as PostgreSQL
    participant X as Outbox Dispatcher
    participant Q as Redis / BullMQ
    participant C as Worker / Deployer
    A->>DB: 单事务写业务意图与Outbox(commandId, revision)
    DB-->>A: commit
    A-->>A: 返回已受理与可查询commandId
    X->>DB: 认领pending命令并读取payload
    DB-->>X: commandId / intentRevision
    X->>Q: add(jobId=commandId)
    Q-->>X: 已接受或已存在
    X->>DB: 标记delivered与尝试信息
    Note over X,Q: 投递后标记前退出会重投；固定commandId去重
    Q-->>C: 至少一次分配
    C->>DB: 检查处理记录与当前intentRevision
    alt 已完成或过期命令
        C->>DB: 回放结果或记录skipped
    else 当前有效命令
        C->>DB: 条件认领执行租约与revision
        C->>C: 执行可重入动作并核对外部结果
        C->>DB: 写阶段、结果与processed标记
    end
    C-->>Q: ack
```

Outbox 不使数据库、Redis 与 Docker 成为一个分布式事务。它保证已提交的命令能重投；消费者必须在崩溃后识别已有容器、快照或备份结果，重复执行才能收敛。过期 intentRevision 只能标记 skipped，不能更新新的服务目标。

- 业务状态与 Outbox 同库同事务；数据库提交后进程退出仍可由 dispatcher 恢复投递。
- 将 `backup/restart` 的期望状态语义定义到 shared 契约，API 与 Deployer 共用。当前 API 返回 null 而 Deployer 默认写 online；统一后命令不得隐式改变上线意图。消费者检查 intentRevision，过期命令不得覆盖新目标。
- 指导以 messageId 持久记录 accepted、dispatched、injected、deferred-to-next-turn 或 failed；RPC ack 只证明引擎收到。
- 幂等键绑定 actor/resource scope（当前 `nb:idem:{header}` 无作用域）；重放缓存前重新验证资源权限。

### 4.3 T2：固定输入与候选部署

Release 从带 revision 的工作区快照构建（当前已有 sourceDigest + 可选 sourceSnapshotId，缺强制快照与模板版本/lockfile 摘要）。Deployer 使用候选容器执行 readiness 和 schema 兼容检查；只有条件更新成功后才改变 servedRelease 指针。

**图 15：有状态应用的候选验证与受控切换。**先在隔离数据副本上验证候选，再暂停旧写者并完成生产数据切换。任一步失败均有回退或明确停机结果；无状态应用可以省去数据切换步骤。

```mermaid
stateDiagram-v2
    [*] --> source_frozen: 固定revision与digest
    source_frozen --> building: Worker构建
    building --> build_failed: 构建失败
    building --> pending_review: 构建成功
    pending_review --> rejected: 审核驳回
    pending_review --> approved: 审核通过
    approved --> candidate_check: 使用隔离数据启动候选
    candidate_check --> candidate_validated: readiness与schema检查通过
    candidate_check --> candidate_failed: 启动或检查失败
    candidate_validated --> switch_prepared: 核对revision并准备切换
    switch_prepared --> candidate_failed: revision过期或准备失败
    switch_prepared --> writer_paused: 阻断新请求，排空并确认旧写者退出
    switch_prepared --> pause_failed: 无法确认旧写者已退出
    pause_failed --> old_serving: 确认旧服务可用，恢复路由
    pause_failed --> recovery_required: 状态不确定，停机告警
    writer_paused --> protection_ready: 创建并校验稳定数据保护点
    writer_paused --> recovering: 保护点失败，不替换原数据
    protection_ready --> production_check: 候选接入生产data并复验
    production_check --> serving: 条件切换servedReleaseId
    production_check --> recovering: 检查失败或revision已过期
    recovering --> old_serving: 保留或回退数据，旧版本复验通过
    recovering --> recovery_required: 回退失败，保持停机并告警
    serving --> retired: 替代版本验证成功或明确下线
    candidate_failed --> [*]: 删除候选，服务指针不变
    rejected --> [*]
    build_failed --> [*]
    old_serving --> [*]
    recovery_required --> [*]
    retired --> [*]
```

分别保存 `desiredReleaseId`、`candidateReleaseId/containerId`、`servedReleaseId/containerId` 与 `switchRevision`。当前实现只在新容器检查后退役旧容器，启动期间可能并行挂载同一 `/data`，不能视为单写者保证。目标协议要求候选验证时不写生产数据，切换时先暂停旧写者；若新版本迁移了 schema，恢复旧服务必须先验证或回退数据。只有 `servedReleaseId` 条件更新成功才能改变代理目标，旧任务不能覆盖后到的发布意图。

### 4.4 T3：一致性数据备份与恢复

Backup 是独立实体，记录 project/environment/node、数据版本、时间、大小、checksum、介质、一致性级别、校验结果与保留策略。当前备份是 Docker archive 流式热打包（`hot:true`），无索引、无校验、无恢复流程。

**图 16：一致性备份与可回退恢复。**输入验证和临时解包在停机前完成；确认写者退出后才创建稳定保护点，保护成功才替换数据。停止失败、保护失败、切换失败和回退失败分别保留可查询结果。

```mermaid
flowchart TB
    subgraph BACKUP[备份：生成并验证数据副本]
        DATA[运行中应用data] --> SNAP[一致性导出或停写快照]
        SNAP -->|成功| PACK[归档并计算checksum]
        SNAP -->|失败| BKFAIL[登记Backup failed]
        PACK --> CHECK{归档与数据校验通过?}
        CHECK -->|是| READY[登记Backup ready]
        CHECK -->|否| BKFAIL
    end
    subgraph RESTORE[恢复：保护后替换与失败回退]
        READY --> VERIFY{授权 / checksum / schema / 临时解包验证?}
        VERIFY -->|失败| REJECT[拒绝恢复，原数据与服务不变]
        VERIFY -->|通过| PAUSE{阻断请求并确认写者已退出?}
        PAUSE -->|无法确认| MANUAL[不启动第二写者，停机告警]
        PAUSE -->|已退出| PRE{稳定数据保护点成功?}
        PRE -->|否| OLD{保留原数据并复验旧服务}
        PRE -->|是| SWITCH[切换数据并启动目标版本]
        SWITCH --> HEALTH{切换、启动与readiness复验成功?}
        HEALTH -->|通过| DONE[记录restore succeeded并清理临时目录]
        HEALTH -->|失败| STOP{确认目标写者已退出?}
        STOP -->|否| MANUAL
        STOP -->|是| ROLLBACK{恢复保护点成功?}
        ROLLBACK -->|否| MANUAL
        ROLLBACK -->|是| OLD
        OLD -->|通过| RESUME[恢复旧服务，记录restore failed]
        OLD -->|失败| MANUAL
        MANUAL --> OP[记录recovery_required，保留原始文件]
    end
```

SQLite 使用一致性导出，或暂停写入并确认进程退出后归档；在线逐个复制数据库与 WAL 文件不能直接视为一致性备份。保护点失败不得替换，切换中断必须依靠持久阶段记录判断数据目录位置，回退失败保持停机并保留原始文件。先完成单机恢复演练，再验证跨节点恢复；RPO（最多可接受的数据丢失时间）与 RTO（恢复服务所需时间）以实测为依据设定。

### 4.5 T4：授权撤销与执行隔离

Grant 不是角色。每条授权记录明确 `subject`、`resource`、`action/scope`、条件、expiry 和撤销版本。当前最接近的机制：私有应用 HMAC token（15 分钟 TTL + 每请求重验）与 cookie（Max-Age=900）；缺撤销版本与作用域模型。

**图 17：授权从签发到撤销的完整闭环。**Grant 是数据库中的授权事实，短期 token 是它的携带凭据；签名有效仍须检查实时账号、资源范围与撤销版本。

```mermaid
flowchart TB
    OWNER[Owner / Admin] -->|定义主体、资源、动作与期限| ISSUE[授权服务校验签发权限]
    ISSUE -->|创建| DB[(Grant / 账号状态 / 授权版本)]
    DB -->|grantId与当前version| SIGN[签发短期token]
    SIGN -->|token或HttpOnly cookie| CLIENT[访问者]
    CLIENT -->|请求与凭据| VERIFY[检查签名、到期与请求范围]
    VERIFY -->|初验通过| CHECK[读取实时授权并检查主体与version]
    CHECK -->|查询| DB
    DB -->|有效状态与授权条件| CHECK
    VERIFY -->|无效| DENY[拒绝并记录原因]
    CHECK -->|有效且允许该动作| RESOURCE[预览 / 应用 / 导出]
    CHECK -->|过期、撤销或越权| DENY
    RESOURCE --> AUDIT[适用访问审计]
    DENY --> AUDIT
    OWNER -->|撤销指定Grant| REVOKE[校验撤销权限并持久更新version]
    REVOKE -->|失效事实| DB
    REVOKE -.->|撤销通知| LIVE[关闭关联WebSocket / 流式连接]
```

下一次请求读取 Grant 新版本时拒绝旧 token；已建立的长连接需登记 grantId、订阅撤销通知并定期复验，不能只依赖一次握手。上述是目标设计；现状私有应用只会按签发用户和 owner/admin 权限逐请求重验，没有独立 Grant 与链接撤销版本。

首先修复幂等缓存主体作用域、public 可见性冲突和应用 cookie 隔离。浏览器内嵌预览使用不含 `allow-same-origin` 的 iframe 与内存 storage shim，隔离该页面与平台存储；Worker 生成运行在子进程中，使用环境变量过滤和工具守卫，两者属于不同边界，不能推导为项目已具备操作系统级隔离。MCP 凭据应按项目和工具最小授权，执行时注入私有配置；项目级文件、进程、资源与网络隔离仍是后续建设。组织、单点登录（SSO）和 tenantId 依赖项目角色模型及数据回填。

### 4.6 T5：多节点、观测与生成质量

- **节点与工作区：**引入 workspace revision 与 ownershipEpoch；目标节点已有非空目录也必须比较 revision（当前 restore 只写空目标，fork seed 仅填空工作区）。归档校验后再切换所有权，旧 epoch 执行者不得提交状态。
- **预览：**【工作区改动】已有 node-scoped boot sweep、idle reap、死节点 GC（心跳落后 5 分钟判死）和节点队列；后续补齐 instance lease 与旧节点 stop fencing。
- **调度与排空：**保留公共 intake 与节点定向队列；drain 停止接新任务，完成或安全中止当前执行并确认快照/制品已归档，再迁移业务数据。无可用 `/data` 副本时明确失败。
- **观测：**统一 correlationId 贯穿请求（当前已有 `x-request-id` 透传）、turn、release、operation、node 与日志；5xx/延迟按实际响应统计；费用关联价格版本和项目/成员。
- **生成质量：**关联需求、指导、diff、构建门与快照；模板声明 build/readiness/backup/schema 契约；用 faux/mock 输入评估可运行率、修复次数、耗时和费用。

### 4.7 实施阶段与验收

**图 18：按技术依赖排列的实施阶段。**状态与归档安全先行；一致性恢复和固定输入是候选切换、跨节点迁移的前提；团队角色与环境访问模型完成后才能接入 SSO。阶段表示验收门槛，阶段内部工作可并行。

```mermaid
flowchart TB
    S1[阶段1：现有契约与安全基础<br/>动作语义 / 幂等作用域 / 归档排除 / 指标]
    S2[阶段2：发布与恢复协议<br/>Outbox / 固定输入 / readiness / 保护点 / 单写者]
    S3[阶段3：多节点正确性<br/>ownershipEpoch / 预览租约 / drain / 数据迁移]
    S4[阶段4：团队与企业扩展<br/>项目角色 / 环境权限 / SSO / 租户费用]
    S1 -->|动作与归档规则已统一| S2
    S2 -->|数据恢复和旧执行者阻断已验证| S3
    S3 -->|资源归属和环境边界已明确| S4
```

| 阶段 | 技术交付 | 前置与验收门槛 |
| --- | --- | --- |
| 1. 契约、安全与观测基础 | shared 动作语义；幂等 actor/resource scope 与回放前授权；public/cookie 语义；统一归档排除；代码 restore 保护失败即中止；实际 response metrics | API→Deployer 完整链路验证下线后 backup/restart 不改变意图；两用户同 key 同哈希也不能跨用户回放；park/undo 失败不删树；归档不带物化凭据 |
| 2. 发布与恢复可靠性 | guidance 状态；Outbox；workspace revision 与固定快照；candidate/served 指针；readiness/schema 门；一致性 Backup、保护点和 restore operation；最小 Grant 与撤销版本 | 依赖阶段1契约。DB提交后进程退出仍能投递；候选失败不切指针；新旧无并发写者；恢复失败可回退或明确停机；撤销后 HTTP 与适用长连接失效 |
| 3. 多节点正确性 | ownershipEpoch；preview instance lease；节点 drain；单写者数据迁移；容量与节点队列 | 依赖固定快照和可恢复数据。双 Worker 重启不误清扫；节点 A→B→A 不使用旧工作区；旧 epoch 不能提交或停止新实例；无数据副本不得空启动 |
| 4. 团队与企业 | ProjectRole/tenantId；环境隔离；SSO 与账号撤销；费用版本和 MCP 审计 | 依赖 Grant、资源归属与环境权限。通过跨租户和角色矩阵；环境独立发布/恢复；SSO撤销同步本地账号与连接状态 |

这些是后续建议增加的验证，未在本次文档工作中执行。单元/契约测试验证状态、动作与权限；API 集成验证 handler、幂等和数据库；故障注入覆盖 DB commit 后 API 退出、Redis 不可用、执行者中断、readiness 超时、保护点失败和恢复中断；双节点集成覆盖旧节点恢复与租约交接。生成测试使用 faux/mock provider，容器健康与业务数据恢复需以实际 Docker/文件系统演练确认。

### 4.8 数据迁移与回退

1. 先定义 shared 状态/operation 契约，再增加数据库 schema；生产者、消费者、代理和前端按兼容窗口逐项升级。
2. 增加 Outbox 后保留旧队列任务兼容期；消费者检查 intentRevision 并拒绝过时命令。
3. 回填 `servedReleaseId` 时从容器和代理实际版本核对；无法确认的项目标记 needs_reconciliation。
4. 统一归档排除策略时检查历史快照/制品，必要时受控重打包，不记录密钥明文。
5. 在数据副本演练 restore 和回退，再启用生产入口；schema 不兼容时明确停止。
6. 分批启用租户、Grant 撤销和节点归属迁移，保留只读校验及回退路径。

## 附录：缺口清单、部署参数与实现索引

### A. 当前设计缺口与影响

下表把“问题”限定为已核对的实现边界；未实现的协议写在第四部分目标设计中，不在此处当作现状。第五列是必要的后续收敛方向，不是已经完成的修复。

| 领域 | 当前行为与短迹线 | 影响 | 必要的后续收敛 |
| --- | --- | --- | --- |
| 一致性：命令状态 | API 对 `restart/backup` 不改变 desired；Deployer 消费时将两者映射为 online | 已下线项目在 backup/restart 后可能被重新拉起；只测 API 语义不足以验证整条链 | 在 shared 契约定义动作目标；端到端验收“下线→backup/restart→仍 offline” |
| 可靠性：DB 到队列 | 业务提交后分步 PUBLISH 与入队；失败不回滚，靠孤儿扫描补投 | 客户端收到 202 不代表队列已有任务；补投有扫描间隔和恢复预算 | 引入同事务 Outbox、可查询 commandId 与至少一次投递 |
| 发布一致性：服务切换 | Release 激活与 Deployment/容器交接分步；新容器等待门允许 running + starting/none 继续，并会在新建路径退役旧容器 | `active` 不代表服务可用；新旧容器可在窗口内同时挂载 `/data`，不能承诺单写者 | 候选隔离、readiness/schema 门、暂停旧写者、条件更新 served 指针和回退演练 |
| 数据恢复 | `/data` 备份是运行中 Docker archive 热归档，无索引、完整性检查与恢复操作 | SQLite/WAL 等可能在归档期间变化；无法从产品界面确认备份可恢复 | 记录一致性级别和 checksum；保护点、临时解包、恢复复验与故障注入 |
| 归档与恢复保护 | 代码/迁移快照及发布源码 tar 未排除根 `.mcp.json`；ZIP 排除该文件；restore 的 `backend/data` park/unpark 失败只告警且可能继续 | 明文运行配置可能进入归档；根 `data` 与暂移失败的数据无法由 undo 保证恢复 | 统一排除表并先审核历史归档；数据保护失败必须阻止删树和成功终态，恢复中断要能重入 |
| 权限与幂等 | 幂等 Redis key 无 actor/resource scope；哈希含 method、path、canonical body；认证和 admin hook 在回放前，但 owner/状态/配额检查在 handler 内 | 同 key 且同哈希的请求可能跨用户重放缓存响应；不同 body 返回 409，不能描述为无条件拿到缓存 | key 纳入 actor/resource；回放前重新授权并确认资源状态；覆盖 admin 与 owner 路由测试 |
| 访问策略 | 公开判定对非 `private` 的未知项目 visibility 放行；私有 token 重验签发用户；cookie `Path=/` | 可见性需按统一枚举维护；同域各应用共享 cookie 名，暂不支持独立应用会话 | 收敛可见性枚举和 public 变更语义；设计分应用 cookie 与 Grant 撤销 |
| 可观测性 | 应用用量只在找到项目并通过访问授权后关联项目；之后 5xx（含 503）计错误，4xx 不计 | 应用用量不是完整 HTTP 请求账本；不能用它单独解释所有 4xx/503 或端到端延迟 | 明确指标分层，增加实际 status/latency 与 correlationId；区分访问层和应用层请求 |
| 扩展与隔离 | 多节点已有 API/Worker/Deployer 路由；工作区和 `/data` 仍按节点落盘；生成工具守卫不构成 OS 级隔离 | 节点故障不自动迁移业务数据；应用运行隔离不能扩大解释为宿主强隔离 | 定义 ownershipEpoch、节点 drain、数据复制边界；按威胁模型增加进程与网络隔离 |

### B. 权限入口矩阵

| 入口 | 主要凭据与检查 | 当前边界 |
| --- | --- | --- |
| 平台 REST/SSE | JWT、每请求用户状态检查、owner/admin 与路由状态；适用变更路由可要求幂等键 | 幂等回放仍在认证与 admin 检查之后、资源 handler 之前；SSE 事件正文从 PostgreSQL 重放 |
| 预览代理 | previewId 能力标识、预览状态与代理路径检查 | 能力与状态绑定，不等于通用用户角色；HTTP/WebSocket 都受 API 代理控制 |
| 已发布公开应用 | 项目或活动 Release 的 public 判定 | 项目与 Release 可见性分开生效；未知项目 visibility 目前可能按公开放行 |
| 已发布私有应用 | 15 分钟 HMAC `nb_access` 或已交换的 HttpOnly cookie；逐请求校验签发用户 | 独立 Grant 和链接撤销版本尚未实现；查询参数形式的 token 可能被浏览器历史或被访问日志记录，签发后尽快交换 cookie |
| 源码导出 | 短期签名下载 token；签发时做 owner/admin 检查与审计 | 下载 token 本身即能力凭据，只能依赖过期时间与下载审计 |
| Deployer 内部 API | 节点网络路径；可选 `x-nb-internal-token` | token 未设置时依赖网络边界，不应视为独立身份认证 |

### C. 默认端口、队列与运行参数

| 项目 | 当前默认 |
| --- | --- |
| Host 入口 | web/Nginx 宿主 :3100 → 容器 :80（唯一入口） |
| REST / SSE | Nginx → api:8080；SSE 关闭代理缓冲（`x-accel-buffering: no` + reply.hijack） |
| 预览 | API → Worker :4100—4199（设置可调，节点 env 优先），HTTP/WS |
| 发布应用 | API → 应用容器 :3000，HTTP 代理（无宿主端口映射，容器名 DNS 反代） |
| Deployer 内部查询 | :8090（`x-nb-internal-token` 可选） |
| process 回退运行端口 | Worker :4300—4399 |
| PostgreSQL / Redis | 默认不发布宿主端口 |
| 项目 `/data` | `deploy/data/apps/{sha256(projectId)[0:16]}` |
| 生成并发 | 设置默认 2（范围 1-16/1-32）；每实例 `max(1, min(WORKER_CONCURRENCY, 设置值))` |
| 队列并发 | generation=合成值 / preview=4 / publish=1 / snapshot=1 / deploy=2 |
| Deployer 镜像构建 | Semaphore 1（构建内存峰值约 3 倍，防 OOM 1GB 容器） |
| 用户配额 | 活跃 turn 4 / 每用户预览 2 / 全平台预览 0=不限制【工作区改动】 |
| 工作区锁 / turn lease | 900 秒 / 120 秒；锁心跳续期 30 秒 |
| Worker 心跳 / 周期 sweep | 30 秒 / 60 秒（空闲回收+孤儿恢复互斥不重叠） |
| 孤儿判定 | running 无 lease / queued 超 90 秒无 job；恢复预算 2 次（48h 计数） |
| Deployer reconcile | 30s（最小 5s）；失败退避 10 分钟 / 连续 5 次；leader 租约 max(30s, 2×interval) |
| 节点心跳 | 30s（独立定时器）；api 3 次未收到判 stale |
| 预览 probeReady | 前端 45s/750ms；后端 60s（/health/live→/ 回退）；starting 超 5 分钟判死 |
| 预览心跳 / 空闲回收 | 客户端 20 秒 / 复用阈值 90 秒 / 空闲 30 分钟 |
| smoke 检查 | launch 15s / goto 30s / mount 15s / API settle 3s |
| Turn-end build gate | 默认开启；超时 8 分钟；最多一次修复轮 |
| 引擎 idle watchdog | 30 分钟无事件 abort；交互超时 30 分钟 |
| steer / 取消标志 TTL | 各 3600 秒 |
| 限流 | 登录 5 次/60s；API 900 次/60s（env 可改，0=禁用） |
| 幂等 / JWT / 私有应用 / 导出签名 | 24 小时 / 12 小时 / 15 分钟 / 5 分钟 |
| SSE | 每副本 5000 流上限；心跳帧 15s；重放批 500 条 |
| 附件 | 图片 ≤4×4.5MB（base64 ≤6M 字符）；文档 ≤4×8MB（base64 ≤11M 字符） |
| 文件与数据 | 文件树 10000 条；单文件 1MB；数据 200 文件/512KB；SQLite 64MB（平台）/32MB（卷）；rows 200 行 |

设置默认值只影响新安装（种子 onConflictDoNothing），已有数据库设置可能不同。并发是实例上限，不是全局容量。

### D. 源码索引

| 功能/技术主题 | 主要实现入口 |
| --- | --- |
| 项目、工作台、指导 | [home.tsx](../../packages/platform-web/src/features/user/home.tsx)、[workspace/index.tsx](../../packages/platform-web/src/features/user/workspace/index.tsx)、[composer.tsx](../../packages/platform-web/src/features/user/workspace/composer.tsx)、[conversations.ts](../../packages/platform-server/src/routes/conversations.ts) |
| 事务受理与事件 | [turns.ts](../../packages/platform-server/src/lib/turns.ts)、[flows.ts](../../packages/platform-server/src/lib/flows.ts)、[events.ts](../../packages/platform-server/src/lib/events.ts)、[app.ts](../../packages/platform-server/src/app.ts) |
| 生成执行与门 | [turn-runner.ts](../../packages/platform-worker/src/engine/turn-runner.ts)、[build-gate.ts](../../packages/platform-worker/src/engine/build-gate.ts)、[orphan.ts](../../packages/platform-worker/src/generation/orphan.ts)、[snapshot-finalizer.ts](../../packages/platform-worker/src/engine/snapshot-finalizer.ts) |
| 预览 | [previews.ts](../../packages/platform-server/src/routes/previews.ts)、[proxy/preview.ts](../../packages/platform-server/src/proxy/preview.ts)、[preview/processor.ts](../../packages/platform-worker/src/preview/processor.ts)、[smoke.ts](../../packages/platform-worker/src/preview/smoke.ts)、[backend-restart.ts](../../packages/platform-worker/src/preview/backend-restart.ts) |
| 发布与审核 | [publish/processor.ts](../../packages/platform-worker/src/publish/processor.ts)、[admin/releases.ts](../../packages/platform-server/src/routes/admin/releases.ts)、[release-deployment-bridge.ts](../../packages/platform-server/src/lib/release-deployment-bridge.ts)、[deployment.ts](../../packages/platform-server/src/routes/deployment.ts) |
| Docker、协调与备份 | [deploy/operations.ts](../../packages/platform-deployer/src/deploy/operations.ts)、[deploy/processor.ts](../../packages/platform-deployer/src/deploy/processor.ts)、[deploy/reconcile.ts](../../packages/platform-deployer/src/deploy/reconcile.ts)、[deploy/plan.ts](../../packages/platform-deployer/src/deploy/plan.ts)、[deploy/spec.ts](../../packages/platform-deployer/src/deploy/spec.ts) |
| 应用访问、复刻、导出 | [apps/serve.ts](../../packages/platform-server/src/apps/serve.ts)、[lib/app-access-token.ts](../../packages/platform-server/src/lib/app-access-token.ts)、[lib/export.ts](../../packages/platform-server/src/lib/export.ts)、[gallery.ts](../../packages/platform-server/src/routes/gallery.ts) |
| 鉴权与幂等 | [lib/jwt.ts](../../packages/platform-server/src/lib/jwt.ts)、[lib/auth.ts](../../packages/platform-server/src/lib/auth.ts)、[lib/idempotency.ts](../../packages/platform-server/src/lib/idempotency.ts)、[lib/ratelimit.ts](../../packages/platform-server/src/lib/ratelimit.ts) |
| 管理与指标 | [admin/insights.ts](../../packages/platform-server/src/routes/admin/insights.ts)、[admin/settings.ts](../../packages/platform-server/src/routes/admin/settings.ts)、[lib/metrics.ts](../../packages/platform-server/src/lib/metrics.ts)、[usage-recorder.ts](../../packages/platform-server/src/lib/usage-recorder.ts) |
| 公共契约 | [schema.ts](../../packages/platform-shared/src/schema.ts)、[constants.ts](../../packages/platform-shared/src/constants.ts)、[events.ts](../../packages/platform-shared/src/events.ts)、[queue.ts](../../packages/platform-shared/src/queue.ts)、[api.ts](../../packages/platform-shared/src/api.ts) |
| Compose 与多机 | [docker-compose.yml](../../deploy/docker-compose.yml)、[web.conf](../../deploy/nginx/web.conf)、[ha/README.md](../../deploy/ha/README.md)、[server/nodes.ts](../../packages/platform-server/src/lib/nodes.ts)、[deployer/nodes.ts](../../packages/platform-deployer/src/deploy/nodes.ts) |
| 存储与同步 | [storage/types.ts](../../packages/platform-shared/src/storage/types.ts)、[artifact-store.ts](../../packages/platform-worker/src/publish/artifact-store.ts)、[workspace-sync.ts](../../packages/platform-worker/src/generation/workspace-sync.ts)、[snapshot/processor.ts](../../packages/platform-worker/src/snapshot/processor.ts) |

### E. 状态标记与术语

- **当前实现**：以报告基线源码为准；`【工作区改动】` 代表当前工作区存在的未提交实现，不属于基线事实。
- **目标设计**：后续协议与建议。目标状态和验收标准不表示生产环境已经部署或演练。

| 术语 | 在本报告中的含义 |
| --- | --- |
| Turn | 一轮生成任务，包含受理、排队、执行和终态；同项目各 Turn 共享工作区，终态不表示快照 finalizer 已完成 |
| Release | 一份构建与审核记录；`active` 是数据库活动版本指针，不代表容器已运行 |
| Deployment | 项目在运行面的控制记录，保存期望状态、节点归属和 Deployer 写入的容器观测 |
| desired / observed / health | desired 是目标状态；observed 是容器实测；health 是探针结果，三者均不能单独等价于业务 readiness |
| readiness / smoke | readiness 判断应用能否接收业务请求；smoke 是浏览器基础检查。前端能打开、smoke 通过与业务可用是不同结论 |
| lease / fencing | lease 是带过期时间的执行租约；fencing 用递增世代号阻止旧执行者提交或操作当前资源 |
| Outbox / commandId / revision | Outbox 同业务事务保存待投递命令；commandId 标识命令；revision 标识意图版本，用来拒绝旧任务 |
| Grant | 对主体、资源、动作、期限与撤销版本的授权记录；平台角色不能代替具体资源授权 |
| finalizer | Worker 本进程中按项目串行的快照 Promise 链；不是 Redis 队列或跨进程屏障 |
| DLQ | 死信队列，保存执行失败的任务供诊断或重投；当前用 BullMQ failed 集承担该用途 |
| RPO / RTO | RPO 是可接受的数据丢失窗口；RTO 是恢复服务的目标时长，需通过演练设定 |
| 幂等键 / 请求哈希 | 键定位重试记录，哈希确认 method、path 与规范化 body 相同；当前均不含用户身份 |
| checksum / sourceDigest | checksum 校验归档完整性；sourceDigest 是源码归档摘要，只有固定构建输入才能证明它对应全部实际构建源码 |
