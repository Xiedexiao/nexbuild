// Express 入口（冻结约定）：
//   - 必须监听 process.env.PORT（平台分配端口：预览 api_port / 发布 runtime 端口）
//   - 必须保留 GET /health/live（平台健康检查）
//   - 必须保留 GET /api/health（前端连通性探测，无鉴权；frontend/src/hooks/useBackendHealth.ts 轮询此端点）
//   - 新路由放 src/routes/*.ts，并在下方以 /api/** 前缀挂载
import express from "express";
import { tasksRouter } from "./routes/tasks";

const app = express();
app.use(express.json({ limit: "1mb" }));

app.get("/health/live", (_req, res) => {
	res.json({ ok: true });
});

// 前端连通性探测端点（无鉴权）：返回 {ok:true} 即视为后端可达。
app.get("/api/health", (_req, res) => {
	res.json({ ok: true });
});

app.use("/api/tasks", tasksRouter);

// 未匹配路径 → 404 JSON
app.use((_req, res) => {
	res.status(404).json({ error: "接口不存在" });
});

// 统一错误处理（路由内 next(err) 或同步抛错都会到这里）
app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
	const message = error instanceof Error ? error.message : String(error);
	console.error("[backend error]", message);
	res.status(500).json({ error: "服务器内部错误" });
});

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => {
	console.log(`backend listening on port ${port}`);
});
