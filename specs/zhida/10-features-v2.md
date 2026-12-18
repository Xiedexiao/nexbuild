# NexBuild 功能补全（v2）规格 —— "完成所有的功能"

> 基线：`00-architecture.md`（v1 已交付并验收）。本文件是 v2 功能补全的唯一任务书。
> 契约（已冻结并 rebuild）：`platform-shared/src/{schema,api,constants,events}.ts` 新增
> projects.visibility/published_at、releases.visibility/runtime_state/runtime_port/runtime_pid/runtime_error、
> conversations.source_conversation_id/copied_from_sequence/archived_at、`gallery_enabled` 设置键、
> TemplateOptionDto/GalleryAppDto/ConversationSummaryDto/ExportDto、release.runtime.* 与
> project.visibility.changed / conversation.copied 事件。

## 0. 目标（对照 v1 交付文档 §4/§5 的简化与限制）

| # | 缺口 | v2 目标 |
| --- | --- | --- |
| F1 | 生成应用只能是纯前端静态站 | **全栈模板**：`frontend/` + `backend/`（零依赖 Node 服务约定：监听 `PORT`、提供 `/health/live`），预览可跑后端，发布可托管运行时 |
| F2 | 发布只做静态制品，node 制品仅预留字段 | **node 制品发布与运行时托管**：构建 → `kind:"node"` 清单 → worker 受管进程（端口/健康/重启）→ `/apps/{slug}` 同时服务前端与 `/api` |
| F3 | 用户端无模板概念（"高级"是禁用占位） | **模板中心**：`GET /templates` + 首页模板选择 + `/templates` 页面 |
| F4 | 发布无可见性、无应用市场 | **可见性 + 应用市场**：项目 private/public、发布快照可见性、`GET /gallery` + `/gallery` 页面（`gallery_enabled` 开关） |
| F5 | 无法导出源码 | **源码导出**：`GET /projects/:id/export`（签名令牌）+ 零依赖 store-only ZIP 流式下载 |
| F6 | 单会话，无会话历史/分支 | **会话管理**：列表、切换、复制（按 sequence 分支）、归档；复制产生独立分支并记录来源 |
| F7 | 运行时无管理动作 | **运行时运维**：重启 runtime、回滚切换运行时、离线停止运行时、worker 重启后自愈重启活跃 node 运行时、管理台展示状态 |

明确不在 v2（沿用 v1 记录的理由，写入交付文档）：蓝图 IR/澄清槽位、连接器市场、组织同步、计费结算、
每应用 Docker 镜像发布（node 运行时托管已覆盖"发布可运行全栈应用"；镜像化需 worker 持有 docker socket，
与 §10 安全基线冲突，留 v3 评估）。

## 1. 泳道与所有权

| 泳道 | 独占目录 | 内容 |
| --- | --- | --- |
| L1 引擎 | `packages/platform-worker/src/**`, `packages/platform-worker/test/**` | F1/F2/F7 worker 侧：后端检测与预览托管、node 制品发布与运行时监管、重启/回滚/离线、自愈 |
| L2 服务端 | `packages/platform-server/src/**`, `packages/platform-server/test/**`, `packages/platform-server/drizzle/**` | F3/F4/F5/F6 API + 迁移 + 预览 `/api` 反代 + 管理台运行时动作 |
| L3 用户前端 | `packages/platform-web/src/features/user/**`, `src/api/**`, `src/styles/**` | F3/F4/F5/F6 用户侧 UI |
| L4 管理台 | `packages/platform-web/src/features/admin/**` | F7 管理台：发布可见性/运行时列与重启、概览运行时计数、设置页 gallery_enabled |
| L5 验证 | `scripts/e2e-local.mjs`, `scripts/mock-provider.mjs`（仅按需补充场景）, `specs/zhida/**`, `README.md` | 端到端脚本扩展（全栈场景 + 新功能断言）、文档同步 |

冻结区（仅 orchestrator 改）：`packages/platform-shared/**`、根配置、`deploy/**`（如需新增 env 走 orchestrator）。

## 2. 全栈应用约定（L1/L2/L3/L5 共同遵守）

工作区布局：
```
frontend/             # 前端：frontend/package.json 存在 → vite 构建；否则静态文件直接服务
backend/              # 后端：backend/package.json（可选 scripts.start）或 backend/server.js
  server.js           # 零依赖 Node（也可带依赖，发布时 npm install --omit=dev）
  package.json        # {"scripts":{"start":"node server.js"}}
```
- 后端启动：工作目录 `backend/`，环境 `PORT=<分配端口>`；健康检查 `GET /health/live`（2xx）→ 若不存在则退化为
  `GET /`（<500）并在 60s 内判定。
- 预览：`nb_previews.web_port`（前端，沿用）+ `api_port`（后端）；`/preview/{id}/api/*` → 后端（去前缀），
  其余 → 前端；停止时两者都回收。
- 发布清单（`manifest.json`）：`{kind:"node", staticDir:"static", serverDir:"server", entry:"server/server.js",
  startCommand:"node server.js", sourceDigest, createdAt}`；静态站保持 `{kind:"static", entry:"index.html"}`。
- 运行时：端口取 `RELEASE_PORT_MIN..MAX`(4300-4399)，写 `nb_releases.runtime_port/runtime_state/runtime_pid`，
  健康就绪后 `release.runtime.started{port,url}`；崩溃/健康失败 → `release.runtime.failed{error}`，最多自愈重启 2 次。
- `/apps/{slug}/*`：`staticDir` 优先（精确路径→SPA fallback），`/api/*` 与非静态路径反代到 `runtime_port`。

## 3. 验收（L5 的 e2e 必须断言）

1. **全栈链路**：mock 提示词含"全栈" → 4 文件落盘 → 预览 `/preview/{id}/` 返回前端标记且
   `/preview/{id}/api/hello` 返回后端 JSON → 发布后 `/apps/{slug}/` 与 `/apps/{slug}/api/hello` 均可用 →
   `release.runtime.started` 事件与 release.runtimeState=running → 重启 runtime 后仍可用 → 离线后 404 且进程停止。
2. **模板**：`GET /templates` 非空；带 `templateKey` 创建项目成功并在项目上回显。
3. **可见性/市场**：项目设为 public 且已发布 → `GET /gallery` 含该应用；`gallery_enabled=false` 时为空。
4. **导出**：`GET /projects/:id/export` 返回 `downloadUrl`；下载得到 ZIP（前 2 字节 `PK`，含 index.html 条目）。
5. **会话**：`GET /projects/:id/conversations` ≥1；复制后新会话出现、事件序列独立、`conversation.copied` 事件存在。
6. **回归**：原有 15 步静态链路仍全绿；`npm run check` 0 错；各包 tsgo/biome/vitest 绿。

## 4. 风险与约定

- 端口分配与进程监管必须可注入（沿用 L1 既有 probe/registry 设计），测试用假实现。
- 运行时进程与预览进程都属"可重建状态"：worker 重启后按 DB（activeReleaseId + kind=node + runtime_state=running）
  做一次 reconcile 自愈重启；失败不阻塞启动。
- 所有新增写操作要审计（admin 动作）或幂等（变更类命令）。
- 不得新增第三方依赖；ZIP/健康探测/端口探测均自实现。
