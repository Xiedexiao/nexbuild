// SQLite 连接与建表（冻结约定）：所有持久化必须经过本文件导出的 db。
// 使用 Node 内置 node:sqlite（DatabaseSync），无需原生编译依赖。
//
// 数据库文件位置：
//   - 设置了 DATA_DIR（发布容器固定 DATA_DIR=/data）→ $DATA_DIR/app.db
//   - 未设置（本地开发 / 平台预览）                → backend/data/app.db
//     （tsx 运行时 __dirname=backend/src，编译产物运行时 __dirname=backend/dist，
//       两者 join(__dirname, "..", "data") 都落在 backend/data/）
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

function resolveDbPath(): string {
	const dataDir = process.env.DATA_DIR;
	if (typeof dataDir === "string" && dataDir.trim() !== "") {
		return join(dataDir, "app.db");
	}
	return join(__dirname, "..", "data", "app.db");
}

const dbPath = resolveDbPath();
mkdirSync(dirname(dbPath), { recursive: true });

export const db = new DatabaseSync(dbPath);

// 建表：业务新表一律加在这里（CREATE TABLE IF NOT EXISTS，幂等）。
db.exec(`
	CREATE TABLE IF NOT EXISTS tasks (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		title TEXT NOT NULL,
		status TEXT NOT NULL DEFAULT 'pending',
		description TEXT,
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL
	)
`);

/** 统一的 ISO 时间戳（UTC）。 */
export function nowIso(): string {
	return new Date().toISOString();
}
