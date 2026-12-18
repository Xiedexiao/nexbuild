// Minimal streaming tar reader (no dependencies) for `GET /containers/{id}/archive` responses.
//
// The deployer must never buffer a whole app data volume in memory, so this parser is incremental:
// it walks 512-byte headers, skips entry payloads it does not need, captures only the requested
// files (size-capped), and stops the moment the byte budget is exhausted. PAX ('x') and GNU ('L')
// long-name headers are honoured because Go's archive/tar (what the Engine writes) emits them.
import type { Readable } from "node:stream";

export const TAR_BLOCK = 512;

export interface TarEntryHeader {
	name: string;
	type: "file" | "dir" | "symlink" | "other";
	size: number;
	mode: number;
	mtimeMs: number | null;
}

export interface TarScanOptions {
	/** hard budget on streamed bytes; parsing stops (truncated=true) once exceeded */
	maxTotalBytes?: number;
	/** return "capture" to retain an entry's payload in `captured` */
	onEntry?: (entry: TarEntryHeader) => "capture" | "skip";
	/** per-entry capture cap */
	maxCaptureBytes?: number;
}

export interface TarScanResult {
	entries: TarEntryHeader[];
	captured: Map<string, Buffer>;
	/** some entries were dropped by a cap, or the stream stopped before the end-of-archive marker */
	truncated: boolean;
	bytes: number;
	complete: boolean;
}

interface CurrentEntry {
	header: TarEntryHeader;
	capture: boolean;
	remaining: number;
	padRemaining: number;
	chunks: Buffer[];
	written: number;
}

interface PendingOverrides {
	path?: string;
	size?: number;
	mtimeMs?: number;
}

const DEFAULT_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_CAPTURE_BYTES = 512 * 1024;
/** synthetic entry names marking a PAX/GNU metadata payload that must not be reported as a file */
const META_PREFIX = "__meta__";

function parseNumeric(buffer: Buffer, offset: number, length: number): number {
	if (length === 0) return 0;
	if ((buffer[offset] & 0x80) !== 0) {
		// base-256 (binary) encoding, used by Go for large sizes
		let value = BigInt(buffer[offset] & 0x7f);
		for (let i = 1; i < length; i++) value = value * 256n + BigInt(buffer[offset + i]);
		return Number(value);
	}
	const text = buffer
		.subarray(offset, offset + length)
		.toString("utf8")
		.replace(/\0.*$/s, "")
		.trim();
	if (text === "") return 0;
	const parsed = Number.parseInt(text, 8);
	return Number.isFinite(parsed) ? parsed : 0;
}

function readString(buffer: Buffer, offset: number, length: number): string {
	const raw = buffer.subarray(offset, offset + length);
	const end = raw.indexOf(0);
	return raw.subarray(0, end === -1 ? raw.length : end).toString("utf8");
}

function isZeroBlock(buffer: Buffer): boolean {
	for (let i = 0; i < buffer.length; i++) {
		if (buffer[i] !== 0) return false;
	}
	return true;
}

function parsePaxRecords(payload: Buffer): PendingOverrides {
	const overrides: PendingOverrides = {};
	let offset = 0;
	while (offset < payload.length) {
		const space = payload.indexOf(0x20, offset);
		if (space === -1) break;
		const length = Number.parseInt(payload.subarray(offset, space).toString("utf8"), 10);
		if (!Number.isFinite(length) || length <= 0) break;
		const record = payload.subarray(space + 1, offset + length);
		const newline = record.lastIndexOf(0x0a);
		const body = record.subarray(0, newline === -1 ? record.length : newline).toString("utf8");
		const eq = body.indexOf("=");
		if (eq > 0) {
			const key = body.slice(0, eq);
			const value = body.slice(eq + 1);
			if (key === "path") overrides.path = value;
			else if (key === "size") {
				const size = Number.parseInt(value, 10);
				if (Number.isFinite(size)) overrides.size = size;
			} else if (key === "mtime") {
				const mtime = Number.parseFloat(value);
				if (Number.isFinite(mtime)) overrides.mtimeMs = Math.round(mtime * 1000);
			}
		}
		offset += length;
	}
	return overrides;
}

/** Incremental tar parser: feed chunks, read `result` when the stream ends. */
export class TarParser {
	private readonly options: TarScanOptions;
	private readonly maxTotalBytes: number;
	private readonly maxCaptureBytes: number;
	private header: Buffer | null = null;
	private headerFill = 0;
	private current: CurrentEntry | null = null;
	private overrides: PendingOverrides = {};
	private longName: string | null = null;
	private readonly entryList: TarEntryHeader[] = [];
	private readonly capturedMap = new Map<string, Buffer>();
	private totalBytes = 0;
	private truncatedFlag = false;
	private completeFlag = false;
	private doneFlag = false;

	constructor(options: TarScanOptions = {}) {
		this.options = options;
		this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
		this.maxCaptureBytes = options.maxCaptureBytes ?? DEFAULT_MAX_CAPTURE_BYTES;
	}

	get done(): boolean {
		return this.doneFlag;
	}

	get result(): TarScanResult {
		return {
			entries: [...this.entryList],
			captured: new Map(this.capturedMap),
			truncated: this.truncatedFlag,
			bytes: this.totalBytes,
			complete: this.completeFlag,
		};
	}

	push(chunk: Buffer): void {
		let offset = 0;
		while (offset < chunk.length && !this.doneFlag) {
			if (this.totalBytes >= this.maxTotalBytes) {
				this.truncatedFlag = true;
				this.doneFlag = true;
				return;
			}
			const budget = this.maxTotalBytes - this.totalBytes;
			if (this.current !== null) {
				offset = this.consumeData(chunk, offset, budget);
				continue;
			}
			const needed = TAR_BLOCK - this.headerFill;
			const take = Math.min(needed, chunk.length - offset, budget);
			if (this.header === null) this.header = Buffer.alloc(TAR_BLOCK);
			chunk.copy(this.header, this.headerFill, offset, offset + take);
			this.headerFill += take;
			this.totalBytes += take;
			offset += take;
			if (this.headerFill === TAR_BLOCK) {
				const block = this.header;
				this.header = null;
				this.headerFill = 0;
				this.handleHeader(block);
			}
		}
	}

	end(): void {
		if (this.doneFlag) return;
		if (this.headerFill !== 0 || this.current !== null) this.truncatedFlag = true;
		this.doneFlag = true;
	}

	private consumeData(chunk: Buffer, offset: number, budget: number): number {
		const entry = this.current;
		if (entry === null) return offset;
		if (entry.remaining > 0) {
			const take = Math.min(entry.remaining, chunk.length - offset, budget);
			if (entry.capture) {
				if (entry.written + take > this.maxCaptureBytes) {
					const allowed = Math.max(0, this.maxCaptureBytes - entry.written);
					if (allowed > 0) entry.chunks.push(Buffer.from(chunk.subarray(offset, offset + allowed)));
					entry.written += allowed;
					this.truncatedFlag = true;
				} else {
					entry.chunks.push(Buffer.from(chunk.subarray(offset, offset + take)));
					entry.written += take;
				}
			}
			entry.remaining -= take;
			this.totalBytes += take;
			return offset + take;
		}
		if (entry.padRemaining > 0) {
			const take = Math.min(entry.padRemaining, chunk.length - offset, budget);
			entry.padRemaining -= take;
			this.totalBytes += take;
			return offset + take;
		}
		if (entry.capture) {
			if (entry.header.name.startsWith(META_PREFIX)) this.flushMeta(entry);
			else this.capturedMap.set(entry.header.name, Buffer.concat(entry.chunks));
		}
		this.current = null;
		return offset;
	}

	private handleHeader(block: Buffer): void {
		if (isZeroBlock(block)) {
			// end-of-archive marker
			this.completeFlag = true;
			this.doneFlag = true;
			return;
		}
		const rawType = block.subarray(156, 157).toString("utf8");
		const headerSize = parseNumeric(block, 124, 12);
		if (rawType === "x" || rawType === "g" || rawType === "L") {
			// metadata entry: its payload carries the override for the next real entry. Captured under
			// a synthetic name and folded into `overrides`/`longName` when the payload completes.
			this.current = {
				header: { name: `${META_PREFIX}${rawType}`, type: "other", size: headerSize, mode: 0, mtimeMs: null },
				capture: true,
				remaining: headerSize,
				padRemaining: (TAR_BLOCK - (headerSize % TAR_BLOCK)) % TAR_BLOCK,
				chunks: [],
				written: 0,
			};
			return;
		}

		const prefix = readString(block, 345, 155);
		const baseName = readString(block, 0, 100);
		const name = this.longName ?? (prefix === "" ? baseName : `${prefix}/${baseName}`);
		const type =
			rawType === "5"
				? "dir"
				: rawType === "2"
					? "symlink"
					: rawType === "0" || rawType === "\0" || rawType === ""
						? "file"
						: "other";
		const overrideName = this.overrides.path;
		const finalName = overrideName ?? name;
		const mtimeSeconds = parseNumeric(block, 136, 12);
		const header: TarEntryHeader = {
			name: finalName,
			type,
			size: this.overrides.size ?? headerSize,
			mode: parseNumeric(block, 100, 8) & 0o7777,
			mtimeMs: this.overrides.mtimeMs ?? (mtimeSeconds > 0 ? mtimeSeconds * 1000 : null),
		};
		this.overrides = {};
		this.longName = null;
		this.entryList.push(header);
		const decision = this.options.onEntry?.(header) ?? "skip";
		this.current = {
			header,
			capture: decision === "capture",
			remaining: headerSize,
			padRemaining: (TAR_BLOCK - (headerSize % TAR_BLOCK)) % TAR_BLOCK,
			chunks: [],
			written: 0,
		};
	}

	/** Called by pipe helpers: fold a completed metadata entry into the pending overrides. */
	private flushMeta(entry: CurrentEntry): void {
		const payload = Buffer.concat(entry.chunks);
		if (entry.header.name === `${META_PREFIX}x` || entry.header.name === `${META_PREFIX}g`) {
			const parsed = parsePaxRecords(payload);
			this.overrides = { ...this.overrides, ...parsed };
			return;
		}
		if (entry.header.name === `${META_PREFIX}L`) {
			this.longName = payload.toString("utf8").replace(/\0.*$/s, "").replace(/\n$/, "");
		}
	}
}

/** Consume a tar stream into headers (+ captured payloads), respecting every cap. */
export async function scanTarStream(stream: Readable, options: TarScanOptions = {}): Promise<TarScanResult> {
	const parser = new TarParser(options);
	for await (const chunk of stream) {
		parser.push(Buffer.from(chunk as Buffer));
		if (parser.done) {
			stream.destroy();
			break;
		}
	}
	parser.end();
	return parser.result;
}
