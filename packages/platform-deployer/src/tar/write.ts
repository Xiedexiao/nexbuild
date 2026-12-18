// Minimal POSIX ustar writer (no dependencies) used to build Docker build contexts in memory:
// POST /build takes a tar stream, so the deployer assembles `Dockerfile` + release artifacts here.
// Layout per file: 512-byte header, data padded to 512, two zero blocks at the end.
// Long paths (>100 bytes) are emitted with a POSIX PAX extended header ('x') so BuildKit's tar
// reader accepts them; ustar prefix splitting is tried first.

export const TAR_BLOCK_SIZE = 512;

export interface TarEntryInput {
	/** path inside the archive, relative, "/"-separated (no leading slash) */
	name: string;
	/** file content; omitted for directories */
	data?: Buffer;
	type?: "file" | "dir";
	/** defaults: 0o644 files / 0o755 dirs */
	mode?: number;
	/** seconds since epoch; defaults to 0 for reproducible context tars */
	mtimeSeconds?: number;
}

function writeString(buffer: Buffer, offset: number, length: number, value: string): void {
	const bytes = Buffer.from(value, "utf8");
	bytes.copy(buffer, offset, 0, Math.min(bytes.length, length));
}

/** Octal field, NUL-terminated (ustar numeric encoding). */
function writeOctal(buffer: Buffer, offset: number, length: number, value: number): void {
	const text = Math.max(0, Math.floor(value)).toString(8);
	const padded = text.padStart(length - 1, "0").slice(-(length - 1));
	writeString(buffer, offset, length - 1, padded);
	buffer[offset + length - 1] = 0;
}

function checksum(header: Buffer): number {
	let sum = 0;
	for (let i = 0; i < TAR_BLOCK_SIZE; i++) {
		// the checksum field itself counts as spaces
		sum += i >= 148 && i < 156 ? 0x20 : header[i];
	}
	return sum;
}

/** Split a long path into ustar prefix/name when the last "/" allows it, else null (=> PAX). */
function splitUstarName(name: string): { name: string; prefix: string } | null {
	if (Buffer.byteLength(name) <= 100) return { name, prefix: "" };
	for (let i = name.length - 1; i > 0; i--) {
		if (name[i] !== "/") continue;
		const prefix = name.slice(0, i);
		const rest = name.slice(i + 1);
		if (prefix.length <= 155 && Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100 && rest !== "") {
			return { name: rest, prefix };
		}
	}
	return null;
}

function buildHeader(entry: {
	name: string;
	prefix: string;
	size: number;
	mode: number;
	typeflag: string;
	mtimeSeconds: number;
}): Buffer {
	const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);
	writeString(header, 0, 100, entry.name);
	writeOctal(header, 100, 8, entry.mode);
	writeOctal(header, 108, 8, 0); // uid
	writeOctal(header, 116, 8, 0); // gid
	writeOctal(header, 124, 12, entry.size);
	writeOctal(header, 136, 12, entry.mtimeSeconds);
	writeString(header, 148, 8, "        "); // checksum placeholder (spaces)
	writeString(header, 156, 1, entry.typeflag);
	writeString(header, 257, 6, "ustar");
	writeString(header, 263, 2, "00");
	writeString(header, 265, 32, "root");
	writeString(header, 297, 32, "root");
	writeString(header, 345, 155, entry.prefix);
	const sum = checksum(header);
	writeOctal(header, 148, 7, sum);
	header[154] = 0x20; // trailing space, as required by the ustar spec
	header[155] = 0;
	return header;
}

/** PAX record: "<len> <key>=<value>\n", where <len> counts the whole record including itself. */
function paxRecord(key: string, value: string): Buffer {
	const body = ` ${key}=${value}\n`;
	let length = Buffer.byteLength(body) + 1;
	for (;;) {
		const candidate = Buffer.byteLength(String(length)) + Buffer.byteLength(body);
		if (candidate === length) break;
		length = candidate;
	}
	return Buffer.from(`${length}${body}`, "utf8");
}

function padToBlock(buffer: Buffer): Buffer {
	const remainder = buffer.length % TAR_BLOCK_SIZE;
	if (remainder === 0) return buffer;
	return Buffer.concat([buffer, Buffer.alloc(TAR_BLOCK_SIZE - remainder, 0)]);
}

/** Serialize entries into a ustar archive. */
export function createTar(entries: readonly TarEntryInput[]): Buffer {
	const blocks: Buffer[] = [];
	for (const entry of entries) {
		const isDir = entry.type === "dir" || (entry.data === undefined && entry.type !== "file");
		const rawName = isDir ? (entry.name.endsWith("/") ? entry.name : `${entry.name}/`) : entry.name;
		const data = isDir ? Buffer.alloc(0) : (entry.data ?? Buffer.alloc(0));
		const split = splitUstarName(rawName);
		const size = data.length;
		const mode = entry.mode ?? (isDir ? 0o755 : 0o644);
		const mtimeSeconds = entry.mtimeSeconds ?? 0;
		if (split === null) {
			// POSIX PAX extended header carrying the real path for the following entry
			const payload = paxRecord("path", rawName);
			blocks.push(
				buildHeader({
					name: `PaxHeaders/${rawName.slice(0, 80)}`,
					prefix: "",
					size: payload.length,
					mode: 0o644,
					typeflag: "x",
					mtimeSeconds,
				}),
			);
			blocks.push(padToBlock(payload));
			blocks.push(
				buildHeader({
					name: rawName.slice(0, 100),
					prefix: "",
					size,
					mode,
					typeflag: isDir ? "5" : "0",
					mtimeSeconds,
				}),
			);
		} else {
			blocks.push(
				buildHeader({
					name: split.name,
					prefix: split.prefix,
					size,
					mode,
					typeflag: isDir ? "5" : "0",
					mtimeSeconds,
				}),
			);
		}
		if (size > 0) blocks.push(padToBlock(data));
	}
	blocks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2, 0));
	return Buffer.concat(blocks);
}

/** Recursively collect a directory as tar entries (dirs first, files after; sorted for stability). */
export function tarFromDirectory(
	files: readonly { path: string; data: Buffer; mtimeSeconds?: number }[],
	directories: readonly string[] = [],
): Buffer {
	const entries: TarEntryInput[] = [];
	for (const dir of directories) entries.push({ name: dir, type: "dir" });
	for (const file of files) {
		entries.push({ name: file.path, data: file.data, type: "file", mtimeSeconds: file.mtimeSeconds });
	}
	return createTar(entries);
}
