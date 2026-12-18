// Audit trail writes (nb_audit): admin actions, login, publish, cancel, ...
// Fail-open by design: an audit write error must not fail the business request.
import type { AuditsRepo } from "../repos/types.ts";

export interface AuditEntry {
	actorId?: string | null;
	action: string;
	resourceType?: string | null;
	resourceId?: string | null;
	payload?: unknown;
}

export async function writeAudit(repo: AuditsRepo, entry: AuditEntry): Promise<void> {
	await repo.insert({
		actorId: entry.actorId ?? null,
		action: entry.action,
		resourceType: entry.resourceType ?? null,
		resourceId: entry.resourceId ?? null,
		payload: entry.payload ?? {},
	});
}

/** Best-effort variant for request paths where an audit failure must not surface. */
export async function writeAuditSafe(
	repo: AuditsRepo,
	entry: AuditEntry,
	logError: (error: unknown, message: string) => void,
): Promise<void> {
	try {
		await writeAudit(repo, entry);
	} catch (error) {
		logError(error, `failed to write audit entry ${entry.action}`);
	}
}
