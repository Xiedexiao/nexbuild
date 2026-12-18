import type { PreviewClientErrorEntry } from "@nexbuild/platform-shared";

/** Keep each batch attached to its original preview until the server acknowledges it. */
export class PreviewErrorRelay {
	private pending = new Map<string, PreviewClientErrorEntry[]>();
	private sending: Promise<void> | null = null;
	private report: (previewId: string, entries: PreviewClientErrorEntry[]) => Promise<unknown>;

	constructor(report: (previewId: string, entries: PreviewClientErrorEntry[]) => Promise<unknown>) {
		this.report = report;
	}

	append(previewId: string, entry: PreviewClientErrorEntry): void {
		const entries = this.pending.get(previewId) ?? [];
		entries.push(entry);
		this.pending.set(previewId, entries);
	}

	flush(): Promise<void> {
		if (this.sending !== null) return this.sending;
		this.sending = this.send().finally(() => {
			this.sending = null;
		});
		return this.sending;
	}

	private async send(): Promise<void> {
		for (const [previewId, entries] of this.pending) {
			while (entries.length > 0) {
				const batch = entries.slice(0, 10);
				await this.report(previewId, batch);
				entries.splice(0, batch.length);
			}
			this.pending.delete(previewId);
		}
	}
}
