// 失败聚类（RSI 飞轮）：把近期 outcome 按稳定签名聚成失败簇，按频次排序，附代表性样本。

export interface OutcomeLike {
	turnId: string;
	state: string;
	failureCode: string | null;
	failureSignature: string | null;
	buildGateStatus: string;
	repairRounds: number;
	buildSignature: string | null;
	smokeStatus: string;
	smokeSignatures: unknown;
	/** 预览产生后浏览器端上报的错误签名（逃逸缺陷）。 */
	clientErrorSignatures?: unknown;
}

export interface FailureCluster {
	signature: string;
	code: string | null;
	count: number;
	sampleTurnIds: string[];
	sampleErrors: string[];
}

/** An outcome counts as healthy when the turn completed without build/smoke failures. */
export function isOutcomeHealthy(row: Pick<OutcomeLike, "state" | "buildGateStatus" | "smokeStatus">): boolean {
	return row.state === "completed" && row.buildGateStatus !== "failed" && row.smokeStatus !== "failed";
}

function smokeSignaturesOf(row: OutcomeLike): string[] {
	if (!Array.isArray(row.smokeSignatures)) return [];
	return row.smokeSignatures.filter((value): value is string => typeof value === "string");
}

function clientSignaturesOf(row: OutcomeLike): string[] {
	if (!Array.isArray(row.clientErrorSignatures)) return [];
	return row.clientErrorSignatures.filter((value): value is string => typeof value === "string");
}

/** Primary failure signature used to cluster one outcome; null for healthy/cancelled outcomes. */
export function primarySignature(row: OutcomeLike): { signature: string; code: string | null } | null {
	if (row.state === "cancelled") return null;
	if (row.state === "completed") {
		if (row.buildGateStatus === "failed" || row.buildSignature !== null) {
			return { signature: row.buildSignature ?? "build:unknown", code: "BUILD" };
		}
		const client = clientSignaturesOf(row);
		if (client.length > 0) return { signature: client[0], code: "CLIENT" };
		const smoke = smokeSignaturesOf(row);
		if (row.smokeStatus === "failed" && smoke.length > 0) {
			return { signature: smoke[0], code: "SMOKE" };
		}
		if (row.smokeStatus === "failed") return { signature: "smoke:unknown", code: "SMOKE" };
		return null;
	}
	const code = row.failureCode ?? "ENGINE";
	const signature =
		row.failureSignature ??
		(code === "BUILD" && row.buildSignature !== null ? row.buildSignature : `fail:${code.toLowerCase()}`);
	return { signature, code };
}

function describe(row: OutcomeLike): string {
	const fromClient = clientSignaturesOf(row);
	const parts = [
		`state=${row.state}`,
		row.failureCode !== null ? `code=${row.failureCode}` : null,
		`build=${row.buildGateStatus}`,
		row.repairRounds > 0 ? `repairs=${row.repairRounds}` : null,
		`smoke=${row.smokeStatus}`,
		fromClient.length > 0 ? `client=${fromClient.join(",")}` : null,
	]
		.filter((part): part is string => part !== null)
		.join(" ");
	return parts;
}

/** Cluster outcome rows by primary failure signature, newest-first samples, sorted by frequency. */
export function clusterOutcomes(rows: readonly OutcomeLike[]): FailureCluster[] {
	const map = new Map<string, FailureCluster>();
	for (const row of rows) {
		const primary = primarySignature(row);
		if (primary === null) continue;
		let cluster = map.get(primary.signature);
		if (cluster === undefined) {
			cluster = { signature: primary.signature, code: primary.code, count: 0, sampleTurnIds: [], sampleErrors: [] };
			map.set(primary.signature, cluster);
		}
		cluster.count += 1;
		if (cluster.sampleTurnIds.length < 5) {
			cluster.sampleTurnIds.push(row.turnId);
			cluster.sampleErrors.push(describe(row));
		}
	}
	return [...map.values()].sort((a, b) => b.count - a.count || a.signature.localeCompare(b.signature));
}
