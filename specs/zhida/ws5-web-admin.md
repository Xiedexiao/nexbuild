# WS5 — 管理台前端 platform-web/admin（admin web lane）

所有权：`packages/platform-web/src/features/admin/**`（仅此目录）。
禁止改动：src/app/**、src/api/**（只可 import 使用）、src/features/user/**（WS4 所有）、platform-shared、其他包、根配置。

## 必读
1. specs/zhida/00-architecture.md（§5 admin API、§9 管理台配置生效路径——页面上要能看出"配置何时生效"）
2. packages/platform-shared/src/{api,constants}.ts —— DTO/设置键全部 import 自 @nexbuild/platform-shared，不要手写重复类型
3. src/api/client.ts（api<T>()、ApiError、newIdempotencyKey）与 src/app/auth.tsx（useAuth 取当前用户/登出）
4. 参考（只读）：/home/xiedexiao/code/smart-build/platform/frontend/src/features/admin/index.tsx（AdminShell：侧栏分组导航+面板切换的组织方式）

## 技术约束
- 与 WS4 相同（React19+antd6、无新依赖、bundler 导入不带扩展名、tab 宽3 行宽120、biome）。
- 类型检查 `cd packages/platform-web && npx tsc --noEmit -p tsconfig.json`——features/user 并行开发中，其报错忽略，保证 features/admin 0 错。
- 中文 UI；管理台整体用 antd Layout（Sider 深色 + Content），桌面优先。

## 交付内容 features/admin/index.tsx（default export AdminApp）
挂载在 /admin/*（外层 BrowserRouter + shell 已做 role=admin 门禁）。内部用嵌套 Routes（相对路径）+ Sider 菜单导航：

### 导航分组与页面
1. **概览** `/admin` (index)：GET /admin/overview → Statistic 卡片（用户/项目/生成中/排队/预览中/已发布/发布总数/并发上限）；项目状态分布（简单表格或 Progress）；30s 自动刷新 + 手动刷新。
2. **用户管理** `/admin/users`：表格（用户名/显示名/角色 Tag/状态/创建时间）；操作：启用/停用（Popconfirm）、编辑（Modal：角色 select、显示名、重置密码输入）；"新建用户"（Modal：username/password/displayName/role）。全部走 /admin/users API，变更带幂等键。不能操作自己的停用/降级（前端禁用+提示）。
3. **模型与供应商** `/admin/models`：
   - 上半：供应商表格（名称/api 类型/baseUrl/key mask/启用开关/操作：编辑、测试连通（POST :test → message 反馈 ok/err）、删除）；"新增供应商"抽屉表单（name、api select(openai-completions|anthropic-messages)、baseUrl、apiKey password 输入、enabled）。
   - 下半：模型表格（显示名/provider/modelId/上下文窗口/启用/默认（Radio 样式，POST :set-default）/操作：编辑、测试、删除）；"新增模型"抽屉。
   - 页顶说明条：**"模型配置在下一次生成轮次生效；默认模型用于新会话。"**（生效路径见架构 §9）
4. **模板管理** `/admin/templates`：表格（key/name/category/version/enabled/更新时间）；编辑抽屉：name/description/category/enabled + systemPrompt、scaffoldPrompt 两个大 TextArea（等宽字体，rows 12）；新建模板；说明条："模板内容在下一轮生成生效；项目创建时绑定 template key。"
5. **平台设置** `/admin/settings`：GET → 表单：registration_enabled(Switch)、user_model_selection_enabled(Switch)、generation_concurrency(InputNumber 1-16)、max_active_turns_per_user、max_active_previews_per_user、preview_idle_timeout_minutes、platform_public_url、default_template_key（select，选项来自模板列表）；保存（PUT，幂等键）→ message.success("已保存，即时生效")。
6. **发布管理** `/admin/releases`：GET /admin/releases 全平台表格（项目名/slug/版本/状态 Tag/创建人/时间/链接）；操作：回滚、下线（同用户端语义，Popconfirm）。
7. **Token 用量** `/admin/usage`：GET /admin/token-usage → 汇总卡片 + 按模型表 + 按用户表；时间范围选择（近7/30天）。
8. **审计日志** `/admin/audits`：GET /admin/audits → 表格（时间/操作人/action/资源/payload 展开行 JSON 预览）；筛选：action 关键字、actor。

### 通用要求
- 每页一个文件（features/admin/pages/*.tsx），index.tsx 只做布局+路由+菜单；菜单选中态与 URL 同步（useLocation）。
- 顶栏：面包屑或页面标题 + 右侧"返回工作台"（href /）+ 用户名 + 退出（useAuth().logout）。
- 所有请求错误用 antd message/notification 呈现 ApiError.message；401 → 调 useAuth().logout。
- 表格分页用后端 limit/offset（users/audits/releases），前端显示总数。
- api 封装放 features/admin/api.ts（薄封装，调 src/api/client 的 api<T>()）。

## 验收
- tsc features/admin 0 错；biome 过（只 check features/admin 目录）。
- vite dev 下 /admin 路由渲染完整（无后端时表格空态/错误提示优雅）。
- 报告列出页面清单与未尽事项。
