// Registry of live child resources (pi engines, vite dev servers) so graceful shutdown can kill
// everything the worker started, and so SIGTERM does not leave orphaned grandchildren.
export interface ShutdownHandle {
	/** human-readable kind for logs, e.g. "engine" | "preview" */
	kind: string;
	id: string;
	stop(): Promise<void> | void;
}

export interface ShutdownState {
	shuttingDown: boolean;
}

export class ShutdownRegistry {
	private handles = new Set<ShutdownHandle>();
	readonly state: ShutdownState = { shuttingDown: false };

	register(handle: ShutdownHandle): () => void {
		this.handles.add(handle);
		return () => {
			this.handles.delete(handle);
		};
	}

	list(): ShutdownHandle[] {
		return [...this.handles];
	}

	async stopAll(): Promise<void> {
		const pending = [...this.handles].map(async (handle) => {
			try {
				await handle.stop();
			} catch {
				// best effort during shutdown
			}
		});
		await Promise.allSettled(pending);
		this.handles.clear();
	}
}
