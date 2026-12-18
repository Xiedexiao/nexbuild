# NexBuild 缺陷清单与修复轮（v3.5，2026-09-16）

> 状态速览（2026-09-16 收口）：B1 ✅（nexbuild_egress 172.31.242.0/24，实测 worker→npmjs 200 + lodash 安装）·
> B2 ✅（visibility 矩阵实测：private 匿名 401 / nb_access 令牌 200+Cookie / public 匿名 200；OR 规则获批）·
> B3 ✅（浏览器全链路 21/21 段通过，platform-web 零缺陷——前任"失败"全为驱动侧 antd v5 旧选择器；证据 /tmp/e3-f2/run-c.log + 35 截图）·
> B4 ✅ GET /previews · B5 ✅ unarchive · B6 ✅ q 搜索（顺带修复 count 查询缺 join 的 500）·
> B7 ✅（process 模式部署行 + shutdown wart 修复，307 测试）·
> B8 ✅（express@4 全链路：预览 npm install→/preview/api/hello→制品含 server/node_modules→硬化容器 /api/hello 200）。
> 追加两项 orchestrator 直修：B9 ✅ mock-provider 前端 fetch 改相对路径（子路径部署下 /api 404）；
> B10 ✅ 部署冷启动假漂移（首协调前 90s 宽限抑制 drift 标红，dto.deploymentDrift + 4 测试用例，317 测试绿）。

> 来源：五泳道报告遗留项 + orchestrator 实测。P0=阻断生产使用；P1=用户可感知缺陷；P2=加固/记录。

## P0（本轮必修）

| # | 缺陷 | 证据 | 修复泳道 |
| --- | --- | --- | --- |
| B1 | worker 无出网：`nexbuild_internal` internal:true 且 worker 只挂 internal → DNS EAI_AGAIN；真实 LLM 供应商不可达；带依赖后端 npm install 必败（mock 全零依赖掩盖） | `docker exec nexbuild-worker-1 node -e fetch(npmjs)` → EAI_AGAIN | E1(D1)：新增固定 `nexbuild_egress 172.31.242.0/24`（普通 bridge），worker/api/deployer 显式挂载；api 不再隐性依赖 runtime 出网 |
| B2 | `/apps/{slug}` 无鉴权：private 可见性发布的应用匿名可访问（visibility 只挡市场列表） | apps/serve.ts 头注释 "No auth (v1: no visibility)" | E2(D2)：private → 需平台登录态签发的短时 `nb_access` 令牌引导 + `/apps/` 路径 Cookie 续期（owner/admin）；public → 匿名不变；配套 `GET /projects/:id/app-access` 铸令牌端点 |

## P1（本轮修）

| # | 缺陷 | 修复泳道 |
| --- | --- | --- |
| B3 | v3 管理台"发布与运行"页、数据库页签、顶栏发布等从未做过浏览器级验证（仅 tsc/build/SSR） | E3(D4)：headless Chromium CDP 实测全链路并修发现项；private 应用"访问"改走 app-access URL |
| B4 | 用户看不到/停不掉自己的历史预览（只有 30min 空闲回收兜底；配额被占时无自助出口） | E2：`GET /previews`（当前用户，含状态/项目名）+ UI 列表停止入口（E3） |
| B5 | 会话归档单向，无恢复 | E2：`POST /conversations/:id/unarchive` + UI（E3） |
| B6 | 管理台部署/发布列表无服务端项目名搜索（前端只过滤当前页） | E2：list 端点加 `q` 参数（项目名/slug ilike） |
| B7 | process 回退模式不写 nb_deployments → 管理台"发布与运行"对 process 部署完全不可见 | E4(D3)：process 模式发布也写部署行（observed 由进程状态映射），协调器不介入 |
| B8 | 带依赖后端全链路（npm install → 预览 → 发布容器）从未验证过（B1 掩盖） | E4：B1 落地后做一次 express 依赖后端冒烟（预览+发布+容器服务） |

## v4 全栈模板轮新增（重步骤 43 实捕，全部已修复）

| # | 缺陷 | 修复 |
| --- | --- | --- |
| B11 | `/preview` 代理 POST/PUT 挂死：Fastify 根实例 JSON 解析器先吃掉 body，hijack 后 pipe 已排空的 raw 流 → 后端按 Content-Length 等字节永远等不到（/apps 早已有 scoped buffer parser，preview 没有） | preview 代理注册进 encapsulated scope + `*`/`application/json` buffer 解析器；`proxyHttpRequest` 增 `preReadBody` 参数（写缓冲并纠正 content-length）；回归测试：POST JSON 字节级透传（server 327 测试绿） |
| B12 | serve.mjs 后端入口硬编码 `/app/server/server.js`：编译型 TS 制品入口是 `server/dist/server.js`（manifest.entry），容器判为 backend:"absent"，/api 全 503 且 data/files 无 sqlite（B8 的 mock 后端恰好叫 server.js 才没暴露） | serve.mjs 读 `/app/manifest.json` 解析 entry（SERVER_ENTRY env 仍优先；APP_MANIFEST 可覆盖供测试）；deployer 集成测试增编译布局用例（115 测试绿）；app-runtime 镜像重建 |
| — | 另：worker `NODE_ENV=production` 使 `npm install` 静默跳过 devDeps（vite/tsx/typescript 全缺）→ 预览 npx 拉错版 vite、发布 build 127 | 四处安装点显式 `--include=dev`（制品生产依赖安装保持 `--omit=dev`） |
| — | mock-provider 关键词扫描命中模板 scaffoldPrompt 自带的"全栈/后端"→ 误入全栈场景覆写平台骨架 | 关键词只匹配"用户需求："分隔符之后的用户原文（5 用例验证） |
| — | vite 6 dev server 对反代 Host（worker:port）403（DNS-rebinding 防护） | 平台渲染的 vite 配置注入 `server.allowedHosts: true` |
| — | 预览后端直接 spawn `tsx`（仅在 node_modules/.bin）→ ENOENT 秒退 | spawnBackend 前置 backend 本地 `.bin` 到子进程 PATH |
| — | manifest 未接线编译命令：startCommand 泄漏 `tsx src/server.ts`、entry 落回不存在路径 | `deriveCompiledStartCommand` 接入 manifest 组装（buildScript 存在时），entry 随之派生 `server/dist/server.js` |

## v4.1 模型协议补齐（用户指出，已修复）

| # | 缺陷 | 修复 |
| --- | --- | --- |
| B13 | 平台 `PROVIDER_APIS` 只有 openai-completions/anthropic-messages，遗漏引擎支持的 **openai-responses**（OpenAI 新一代协议）等；且 server 二元归一化会把任何未知协议强转 completions | 枚举扩为 baseUrl+apiKey 可表达的 5 协议：`openai-completions / openai-responses / anthropic-messages / google-generative-ai / mistral-conversations`（引擎 KnownApi 10 种中 azure/codex-responses、bedrock、vertex、pi-messages 因认证模型超出 baseUrl+apiKey 暂不开放，注释记录）；新增 `asProviderApi` 成员校验归一化替换二元强转；`lib/upstream.ts` 按协议方言探测（responses→POST /responses、gemini→x-goog-api-key+:generateContent、mistral→OpenAI 式 chat）；mock 增 /v1/responses 最小实现；管理台协议下拉 5 选项带说明。测试：upstream.test.ts 8 用例（server 335 绿）；线上冒烟：创建 openai-responses 供应商→:test GET /models ok→模型 :test "responded (responses api)"→清理 204 |

## v4.2 真实模型首单事故（用户浏览器实测发现，已修复）

| # | 缺陷 | 修复 |
| --- | --- | --- |
| B14 | **静默空跑**：qwen3-32b（openai-responses/vLLM，思考模式）params 未配 maxTokens → 平台默认 8192 输出上限被 836 段推理全部耗尽（末条消息 outputTokens=8192、content=""、11 次工具全为只读），引擎照常 turn.completed + preview_ready，用户看到"代码没变化"却是绿状态 | ① 该模型 params.maxTokens 线上调至 32768（管理台模型表单 params JSON 可配，UI 早已支持）；② worker 增 EMPTY_RUN 守卫：scaffold 轮零文件写入且零可见文本 → turn.failed（code=EMPTY_RUN），错误文案直接提示调大 maxTokens/关思考模式；worker 320 测试绿、镜像已上线 |

| B15 | worker 重启后陈旧 ready 预览行残留：子进程随容器死，行仍 ready，反代 502 长达 30 分钟（空闲回收兜底）；用户浏览器实测撞上（生成成功但预览打不开） | worker 启动清扫 `failOrphanedPreviewsOnBoot`：库里所有 ready/starting 行判 failed +"请重新启动预览"+ preview.stopped 事件；上线即自证（重启瞬间正确失败 1 行）。多副本滚动重启需预览租约，记 P2 |

## v4.3 生成体验配置轮（用户需求，已交付）

| # | 项 | 交付与实证 |
| --- | --- | --- |
| F1 | **思考模式管理端可配**：模型表单新增"思考模式"下拉（跟随默认/强制开启/强制关闭），写入 `params.thinking`；worker 物化映射为 pi `reasoning` + `samplingParams.chat_template_kwargs.enable_thinking=false`（pi models.json 原生 samplingParams 逐字合并进请求体，openai-completions/responses 均适用）；`params.samplingParams/compat` 通用透传（高级用户直接写 pi 字段） | 实测：qwen3-32b 设 off 后物化文件含 enable_thinking:false；同一会话短问答 **21.5s/42 token/0 条 reasoning 事件**（对照思考模式 19.5min/49010/1205 段）；worker 325 测试绿（+5 materialize 用例） |
| F2 | **生成并发管理端可配**：既有能力核验（设置页 generation_concurrency 字段 + 服务端 1-16 校验 + worker 经 nb:settings 订阅热更新 BullMQ 并发） | 实测：PUT=3 → overview 回显 3 → worker 日志 "generation concurrency updated {concurrency:3}"，免重启；测毕恢复 2 |
| F3 | 前端视觉重构（react-bits 参考，dark/AI 平台审美） | **已交付上线**：vendoring ClickSpark/ElectricBorder/DecryptedText/CountUp/Aurora（TS 变体，MIT+Commons Clause 署名见 platform-web/VENDOR-REACT-BITS.md），deps 精确 pin ogl@1.0.11+motion@12.43.0；nbTheme（darkAlgorithm，indigo→cyan，分层暗色）接入全部 3 个 ConfigProvider；登录页=Aurora WebGL+玻璃卡片+解密动画标题（懒加载 50KB chunk+WebGL 探测降级+reduced-motion 门控），首页=渐变 hero+CountUp+电光边框创作卡，工作台=玻璃顶栏/渐变气泡/浏览器 chrome 预览框（布局零改动），市场=哈希渐变封面卡，管理台=token 级暗色。门禁全绿（tsc 0/biome 49 文件/build 0/pinned/tsgo 0）；CDP 22 张截图 + 上线后 :3100 部署产物实测（bodyBg rgb(11,14,20)、登录页 2 个 canvas、hero linear-gradient、管理台暗色，截图 /tmp/ui-final-shots/） |

## v4.4 主题三态切换（用户需求，已交付）

深色/浅色/**跟随系统（默认）**：`src/theme/mode.ts`（localStorage `nexbuild-theme-mode` + matchMedia 实时跟随 + 跨标签页 storage 同步，useSyncExternalStore）；`buildNbTheme(effective)` 双 token 集接入全部 3 个 ConfigProvider；theme.css 双方案 CSS 变量（`:root` 浅色 + `[data-theme="dark"]` 深色覆盖），index.html 预渲染内联脚本防 FOUC；切换钮（跟随系统/浅色/深色，带对勾）落在用户顶栏、管理台头部、登录页右上角；登录页 Aurora WebGL 仅深色渲染（浅色用 CSS 渐变晕染），admin Sider/Menu 随主题动态切换。
实证（部署产物无头三模式探测）：系统默认→data-theme=light+bg #f4f6fb；强制 dark→bg #0b0e14+aurora canvas；home/admin 双模式背景与 sider 正确翻转；切换钮三处均在。截图 /tmp/ui-final-shots/04-07。门禁全绿。

## P2（记录/后续，不阻塞）

- ZIP 导出无 zip64（>10k 文件或 >4GiB 明确 400，已文档化）
- 路径守卫为词法（无 symlink 解析）；容器边界=S0，已文档化
- rpc-driver 依赖 pi 0.85.1 RpcClient 私有 stdin 字段（已注释+锁定版本）
- BullMQ 偶发重复投递（终态幂等已兜底；观察项）
- 应用容器（runtime 网，非 internal）默认有出网能力——产品决策：生成应用允许调外部 API；如需收紧，将 runtime 改 internal 并为应用提供受控出口（记录于 20-deployment §7 讨论）
- 无 refresh token（access 12h，过期重登）；密码找回仅管理员重置

## 验收

- E1-E4 落地后：重建镜像+冷重启 → E5(D5) 扩展 e2e（visibility 401/令牌 200/public 匿名 200、previews 列表、unarchive、q 搜索、条件性出网断言）→ 双变体重跑全绿
- E3 浏览器实测记录（截图级描述）入 04-delivery §8.6
