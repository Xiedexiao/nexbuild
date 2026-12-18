// Worker-thread entry for read-only SQLite inspection.
//
// data-files.ts hands every inspection here because node:sqlite's DatabaseSync is synchronous: run
// on the api thread it blocks the entire event loop for as long as the queries take, which stalls
// SSE heartbeats, the liveness probe and every reverse proxy on that replica. One short-lived worker
// per inspection keeps the model simple (no pooled thread state, no handle reuse across requests);
// the caller bounds the blast radius with SQLITE_INSPECTOR_CONCURRENCY and a wall-clock timeout.
//
// Protocol: the request arrives as workerData, exactly one reply is posted, then the thread ends.
// Errors are flattened to plain objects — class instances do not survive structured clone, so
// data-files.ts rebuilds the ApiError from serializeApiError's output.
import { parentPort, workerData } from "node:worker_threads";
import { runSqliteInspectionSync, type SqliteInspection, serializeApiError } from "./data-files.ts";

const port = parentPort;
if (port === null) {
	throw new Error("sqlite-inspector.worker must be started as a worker thread");
}

try {
	const result = runSqliteInspectionSync(workerData as SqliteInspection);
	port.postMessage({ ok: true, result });
} catch (error) {
	port.postMessage({ ok: false, error: serializeApiError(error) });
}
