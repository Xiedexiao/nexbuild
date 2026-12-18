# WS4 — 用户前端 platform-web（user web lane）

所有权：`packages/platform-web/src/features/user/**`、`packages/platform-web/src/api/**`（可扩展，不可破坏现有导出）、`packages/platform-web/src/app/**`（可完善 shell/login 样式，不可改路由结构约定）、`packages/platform-web/src/styles/**`（新建）。
禁止改动：`src/features/admin/**`（WS5 所有）、platform-shared、其他包、deploy、根配置、vite.config.ts/tsconfig.json（如需调整报告 orchestrator）。

## 必读
1. specs/zhida/00-architecture.md（§5 API、§6 事件）
2. packages/platform-shared/src/{api,events,constants}.ts —— **所有 DTO/事件类型从这里 import（@nexbuild/platform-shared），不要手写重复类型**
3. 已有壳层：src/main.tsx、src/app/{shell.tsx,auth.tsx,login.tsx}、src/api/{client.ts,sse.ts}（SSE 订阅器已写好：subscribeConversationEvents）
4. 交互参考（只读）：/home/xiedexiao/code/smart-build/platform/frontend/src/features/{miaoda,workbench,preview,releases}/ 与 docs/功能设计文档.md §7.1/7.2（工作台与 AI 生成页规格：底部大输入框、左下添加/状态、右下模型名+圆形发送；时间线合并消息/工具/文件/交互；预览 iframe 规则）

## 技术约束
- React 19 + antd 6 + react-router-dom 7，无其他新依赖（不装 monaco/tailwind；代码查看用 <pre> + 简单行号）。
- TS strict；web 包内相对导入**不带扩展名**（bundler resolution）；类型检查 `cd packages/platform-web && npx tsc --noEmit -p tsconfig.json`（会连 admin 一起查——WS5 并行在写，若 features/admin 报错且非你所有，忽略之，保证你目录 0 错）。
- 风格：tab 宽3、行宽120；结束前 `npx biome check --write packages/platform-web/src/features/user packages/platform-web/src/api packages/platform-web/src/app packages/platform-web/src/styles`（biome 对 tsx 同样生效）。
- 中文 UI 文案；antd ConfigProvider zhCN。

## 交付内容（UserApp 内部路由，BrowserRouter 已在外层）
### 1. 路由与布局 features/user/index.tsx（default export UserApp）
- 顶部全局 Header：logo "NexBuild"、右侧用户菜单（用户名、管理台入口（role=admin 时，href /admin）、退出）。
- 路由：`/` 首页；`/p/:projectId` 工作台。未匹配 → 首页。
### 2. 首页（妙搭风格）
- 中央大输入框（"描述你想构建的应用，回车生成"）+ 3-4 个示例 prompt 卡片（点击填充）。
- 提交 → POST /projects {prompt, templateKey?}（模板选择：GET 无公开模板接口——v1 不选模板，用平台默认；输入框下留"高级"占位）→ 跳 /p/:id。
- 下方"我的应用"网格：GET /projects；卡片=名称、状态 Tag（draft/generating/preview_ready/published/failed/archived 中文+颜色）、更新时间、点击进工作台；卡片菜单：重命名（PATCH）、归档（DELETE）。
- 空态引导文案。
### 3. 工作台 /p/:projectId（核心页，参考功能设计文档 §7.2）
布局：左侧可折叠会话信息栏（项目名、状态、创建时间）；中区时间线；右侧 Inspector（Tabs：预览/代码/发布），可拖动分栏（简版：固定比例 + 折叠按钮即可）。
- **数据流**：进入 → GET /projects/:id → 得 conversationId → subscribeConversationEvents(id, {after:0, onEvent}) 建时间线（历史重放+增量同一通道）；连接状态指示（connecting/open/error）。
- **时间线**（把 PlatformEvent 投影为条目）：
  - message.created(user) → 用户气泡（右对齐）
  - agent.message.delta → 当前 assistant 气泡流式追加（messageId 分组）；agent.message.completed 定稿
  - agent.reasoning.delta → 折叠的"思考中"灰色块（默认收起）
  - agent.tool.started/completed → 紧凑工具行：图标+工具名+参数摘要+状态（running spinner / ok / fail），可展开看 resultSummary；同 toolCallId 合并
  - agent.file.changed → 文件变更 chips（路径 + created/modified/deleted 颜色），点击跳右侧代码 tab 并选中该文件
  - agent.phase.changed / agent.progress.updated / run.state.changed → 细状态行（灰色小字）
  - turn.completed → 完成卡（用时、token）；turn.failed → 错误卡（error + 重试按钮=重发上一条用户消息）；turn.cancelled → 已取消行
  - interaction.requested → **内联交互卡**：question + options 按钮（select）/确认取消（confirm）/输入框（input）→ POST /interactions/:id/respond {answer}（幂等键）；interaction.responded 后卡片定格显示所选答案；auto=true 显示"已自动处理"
  - model.change.requested → "模型将于下一轮切换为 X" 状态行
  - preview.ready → 卡片带"打开预览"按钮（激活右侧预览 tab）
  - release.* → 发布进度/结果卡（成功含 /apps/{slug} 链接）
  - 自动滚动到底（用户上滚时暂停，出现"回到底部"按钮）
- **底部 Composer**（固定布局，参考 §7.2）：多行 TextArea（autoSize 2-8 行，Enter 发送 Shift+Enter 换行）；左下：状态图标（连接状态+当前 turn 状态）；右下：模型名（Dropdown 选择，GET /models；运行中切换显示"下一轮生效"角标；POST /conversations/:id/select-model）+ 圆形发送按钮（空输入/运行中禁用）。运行中发送按钮变"停止"（POST /turns/:currentTurnId/cancel）。
  - 发送：POST /conversations/:id/messages {content}（幂等键 client.ts newIdempotencyKey）；本地立即插入 pending 用户气泡，等 message.created 事件对齐。
- **预览 tab**：未启动 → "启动预览"按钮 POST /projects/:id/preview；轮询 GET /previews/:id 至 ready → iframe src={preview.url}（sandbox="allow-scripts allow-forms allow-modals allow-popups allow-same-origin" referrerPolicy="no-referrer"）；每 20s POST heartbeat；设备切换（桌面 100% / 平板 720px / 手机 390px 外框宽度）；刷新按钮；stopped/failed → 显示"重新启动"。
- **代码 tab**：GET /projects/:id/files → 树（antd Tree，目录在前排序）；点文件 → GET ?path= → <pre> 展示（等宽字体、行号、>512KB 提示截断）；agent.file.changed 事件触发树刷新（去抖 2s）。
- **发布 tab**：GET /projects/:id/releases 列表（版本、状态 Tag、时间、链接）；"发布新版本"按钮 → Modal（version 默认 v{n+1}、notes）→ POST releases → 列表内该行进 building 态，进度靠时间线 release.* 事件 + 3s 轮询该 release 直到终态；active 行显示"访问"链接（{origin}/apps/{slug}/，新窗口）与复制按钮；superseded/offline 行显示"回滚到此版本"（POST rollback，Popconfirm）；active 行"下线"（POST offline）。
### 4. api/ 扩展（保持现有导出不变）
- api/resources.ts：projects/conversations/models/previews/releases/interactions 的类型化封装（每个函数一行调 api<T>()），供 features/user 使用；DTO 类型 import 自 shared。
### 5. 样式 styles/user.css（或 antd token 定制）：整体浅色、克制；时间线气泡/工具行/交互卡样式。

## 验收
- `npx tsc --noEmit -p tsconfig.json` 你目录 0 错；biome 过。
- `npm run dev --workspace @nexbuild/platform-web` 起 vite，无后端时页面可渲染（登录失败提示优雅）；有后端时全流程可走（orchestrator 集成阶段联调）。
- 报告列出实现的页面/组件清单与未尽事项。
