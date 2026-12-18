// /api/tasks CRUD 示范（冻结约定：新路由参照本文件放 src/routes/，并在 src/server.ts 挂载）。
// 数据一律通过 src/db.ts 的 SQLite 连接读写；列名用 snake_case，接口返回 camelCase。
import { Router } from "express";
import type { SQLOutputValue } from "node:sqlite";
import { db, nowIso } from "../db";

type DbRow = Record<string, SQLOutputValue>;

/** 任务状态集合（与前端 STATUS_META 一致）。 */
const TASK_STATUSES = new Set(["pending", "doing", "done"]);

export interface TaskDto {
	id: number;
	title: string;
	status: string;
	description: string | null;
	createdAt: string;
	updatedAt: string;
}

function text(value: SQLOutputValue | undefined): string {
	if (typeof value === "string") return value;
	return value === null || value === undefined ? "" : String(value);
}

function toDto(row: DbRow): TaskDto {
	return {
		id: Number(row.id),
		title: text(row.title),
		status: text(row.status),
		description: typeof row.description === "string" ? row.description : null,
		createdAt: text(row.created_at),
		updatedAt: text(row.updated_at),
	};
}

/** 路径参数 :id → 正整数；非法输入返回 null（接口应答 400）。 */
function parseId(raw: string): number | null {
	const value = Number.parseInt(raw, 10);
	return Number.isInteger(value) && value > 0 ? value : null;
}

function findTask(id: number): DbRow | undefined {
	return db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as DbRow | undefined;
}

/** 从请求体提取可写字段；title 缺失/为空返回 error。 */
function readTaskInput(body: unknown): { error?: string; title?: string; status?: string; description?: string | null } {
	const source = (body ?? {}) as Record<string, unknown>;
	const title = typeof source.title === "string" ? source.title.trim() : "";
	const status = typeof source.status === "string" && TASK_STATUSES.has(source.status) ? source.status : "pending";
	const description = typeof source.description === "string" && source.description !== "" ? source.description : null;
	if (title === "") return { error: "title 不能为空" };
	return { title, status, description };
}

export const tasksRouter = Router();

// 列表（分页）：GET /api/tasks?page=1&pageSize=20
tasksRouter.get("/", (req, res) => {
	const page = Math.max(1, Number.parseInt(String(req.query.page ?? "1"), 10) || 1);
	const pageSize = Math.min(200, Math.max(1, Number.parseInt(String(req.query.pageSize ?? "20"), 10) || 20));
	const countRow = db.prepare("SELECT COUNT(*) AS count FROM tasks").get() as DbRow | undefined;
	const total = Number(countRow?.count ?? 0);
	const rows = db.prepare("SELECT * FROM tasks ORDER BY id DESC LIMIT ? OFFSET ?").all(pageSize, (page - 1) * pageSize);
	res.json({ items: rows.map(toDto), total, page, pageSize });
});

// 详情：GET /api/tasks/:id
tasksRouter.get("/:id", (req, res) => {
	const id = parseId(req.params.id ?? "");
	if (id === null) {
		res.status(400).json({ error: "id 必须是正整数" });
		return;
	}
	const row = findTask(id);
	if (row === undefined) {
		res.status(404).json({ error: "任务不存在" });
		return;
	}
	res.json(toDto(row));
});

// 创建：POST /api/tasks {title, status?, description?}
tasksRouter.post("/", (req, res) => {
	const input = readTaskInput(req.body);
	if (input.error !== undefined) {
		res.status(400).json({ error: input.error });
		return;
	}
	const now = nowIso();
	const result = db
		.prepare("INSERT INTO tasks (title, status, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
		.run(input.title ?? "", input.status ?? "pending", input.description ?? null, now, now);
	const created = findTask(Number(result.lastInsertRowid));
	res.status(201).json(created === undefined ? { id: Number(result.lastInsertRowid) } : toDto(created));
});

// 更新：PUT /api/tasks/:id {title?, status?, description?}（整体覆盖，字段缺省用原值）
tasksRouter.put("/:id", (req, res) => {
	const id = parseId(req.params.id ?? "");
	if (id === null) {
		res.status(400).json({ error: "id 必须是正整数" });
		return;
	}
	const existing = findTask(id);
	if (existing === undefined) {
		res.status(404).json({ error: "任务不存在" });
		return;
	}
	const source = (req.body ?? {}) as Record<string, unknown>;
	const title = typeof source.title === "string" ? source.title.trim() : text(existing.title);
	if (title === "") {
		res.status(400).json({ error: "title 不能为空" });
		return;
	}
	const status =
		typeof source.status === "string" && TASK_STATUSES.has(source.status) ? source.status : text(existing.status);
	const description =
		typeof source.description === "string" && source.description !== ""
			? source.description
			: source.description === null
				? null
				: typeof existing.description === "string"
					? existing.description
					: null;
	db.prepare("UPDATE tasks SET title = ?, status = ?, description = ?, updated_at = ? WHERE id = ?").run(
		title,
		status,
		description,
		nowIso(),
		id,
	);
	const updated = findTask(id);
	res.json(updated === undefined ? { id } : toDto(updated));
});

// 删除：DELETE /api/tasks/:id
tasksRouter.delete("/:id", (req, res) => {
	const id = parseId(req.params.id ?? "");
	if (id === null) {
		res.status(400).json({ error: "id 必须是正整数" });
		return;
	}
	const result = db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
	if (Number(result.changes) === 0) {
		res.status(404).json({ error: "任务不存在" });
		return;
	}
	res.json({ ok: true });
});
