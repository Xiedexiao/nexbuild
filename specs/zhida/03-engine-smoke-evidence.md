# 引擎冒烟验证记录（orchestrator 实测，2026-09-15）

结论：**pi RPC 模式 + 平台物化 models.json + mock 供应商 = 全链路可用**（WS3 方案成立）。

## 验证环境
- pi bundle：`npm run build` 后的 `packages/coding-agent/dist/bundle/cli.js`（51 files, 7.7 MiB）
- mock 供应商：`node scripts/mock-provider.mjs 18099`（OpenAI 兼容；首轮返回 write(index.html) tool call；tool 结果后返回收尾文本）
- 驱动脚本：/tmp/pi-rpc-smoke.mjs（spawn + JSONL 解析 + 断言）

## 已验证事实
1. **模型配置物化**：`HOME=<ws>/.pi-home`，写 `<ws>/.pi-home/.pi/agent/models.json`：
   ```json
   {"providers":{"mock":{"baseUrl":"http://127.0.0.1:18099/v1","api":"openai-completions","apiKey":"mock",
     "models":[{"id":"mock-model","name":"Mock Model","contextWindow":128000,"maxTokens":8192}]}}}
   ```
   provider 级内联 `apiKey` 即视为已鉴权，无需 auth.json。→ **管理台改供应商/模型 = 重写此文件，下一轮生效**（架构 §9 生效路径成立）。
2. **spawn 参数**：`node <bundle> --mode rpc --provider mock --model mock-model --session-dir <ws>/.sessions`，`cwd=<ws>`，env.HOME 覆盖。
3. **RPC 命令**：stdin `{"type":"prompt","message":"..."}` → `{"type":"response","command":"prompt","success":true}`。
4. **事件流（stdout JSONL）**：`response, agent_start, turn_start, message_start, message_update(assistantMessageEvent: text_delta{delta} / toolcall_start{id,toolName} / toolcall_stop), tool_execution_start{toolName}, tool_execution_end{toolName,result.content[{type:"text",text}]}, message_end, turn_end, agent_end, agent_settled`。
5. **落盘**：引擎执行 write 工具后 `<ws>/index.html` 真实生成，内容与 mock 场景一致。

## 对 WS3 的映射依据
- text_delta → 聚合 → `agent.message.delta`；toolcall/tool_execution_* → `agent.tool.started/completed`；write/edit 的 tool_execution_end → `agent.file.changed`；`agent_settled` → `turn.completed`；stderr/exit≠0 → `turn.failed`。
- 会话续接：`--session-dir` 下 JSONL 即 engine_session_ref 来源（get_state/事件回读）。
