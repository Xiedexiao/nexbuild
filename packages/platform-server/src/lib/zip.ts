// Dependency-free ZIP writer (F5 source export).
// Store-only (compression method 0): entries are copied verbatim, which keeps the writer a pure
// streaming state machine — no compressor, no buffering of file contents, bounded memory.
// Layout produced per entry: local file header (with the streaming bit 3 set) -> file data ->
// data descriptor (crc32 + sizes). After all entries: central directory + EOCD. Because sizes and
// the CRC are only known after the data was streamed, they are written in the descriptor and in
// the central directory; every mainstream unzipper (info-zip, python zipfile, Windows) accepts it.
import { Readable } from "node:stream";

const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const DATA_DESCRIPTOR_SIGNATURE = 0x08074b50;
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
/** 2.0: the minimum version that understands store + data descriptors. */
const VERSION_NEEDED = 20;
/** High byte 3 = UNIX, low byte 30 (zip 3.0) so external attributes carry unix file modes. */
const VERSION_MADE_BY = 0x031e;
/** General purpose bit 3: sizes and crc follow the data in a descriptor. */
const FLAG_DATA_DESCRIPTOR = 0x0008;
const STORE_METHOD = 0;
const UNIX_FILE_MODE = 0o100644;
const MAX_ENTRIES = 0xffff;
const MAX_UINT32 = 0xffffffff;

const CRC32_TABLE = (() => {
	const table = new Int32Array(256);
	for (let index = 0; index < 256; index += 1) {
		let value = index;
		for (let bit = 0; bit < 8; bit += 1) {
			value = (value & 1) !== 0 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
		}
		table[index] = value;
	}
	return table;
})();

/** CRC-32 (IEEE 802.3, the ZIP polynomial) of one chunk, continuing from a previous value. */
export function crc32(chunk: Uint8Array, previous = 0): number {
	let value = (previous ^ 0xffffffff) >>> 0;
	for (let index = 0; index < chunk.length; index += 1) {
		value = ((value >>> 8) ^ (CRC32_TABLE[(value ^ (chunk[index] ?? 0)) & 0xff] ?? 0)) >>> 0;
	}
	return (value ^ 0xffffffff) >>> 0;
}

/** Incremental CRC-32 for streaming entries. */
export class Crc32 {
	private value = 0xffffffff;

	update(chunk: Uint8Array): void {
		let value = this.value;
		for (let index = 0; index < chunk.length; index += 1) {
			value = (value >>> 8) ^ (CRC32_TABLE[(value ^ (chunk[index] ?? 0)) & 0xff] ?? 0);
		}
		this.value = value;
	}

	digest(): number {
		return (this.value ^ 0xffffffff) >>> 0;
	}
}

export interface ZipSourceFile {
	/** Entry name: posix separators, relative, no leading slash. */
	path: string;
	/** Declared byte length (informational; the archive records the streamed length). */
	size: number;
	mtime: Date;
	/** Stream the file contents; the concatenation must equal `path`'s on-disk bytes. */
	read(): AsyncIterable<Buffer>;
}

/** ZIP stores MS-DOS date/time (2s resolution) in local time. */
export function dosDateTime(date: Date): { time: number; date: number } {
	const year = date.getFullYear();
	const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (Math.floor(date.getSeconds() / 2) & 0x1f);
	const dosDate = ((Math.max(year, 1980) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
	return { time: time & 0xffff, date: dosDate & 0xffff };
}

interface CentralEntry {
	name: Buffer;
	crc: number;
	size: number;
	offset: number;
	time: number;
	date: number;
}

function assertZipLimits(count: number): void {
	if (count > MAX_ENTRIES) {
		throw new Error(`cannot archive ${count} entries: the store-only writer has no zip64 support`);
	}
}

/**
 * Streaming ZIP body. Zero-length archives are valid (just an EOCD) and are produced when the
 * workspace contains no exportable file.
 */
export async function* zipChunks(files: AsyncIterable<ZipSourceFile>): AsyncGenerator<Buffer> {
	const central: CentralEntry[] = [];
	let offset = 0;
	for await (const file of files) {
		assertZipLimits(central.length + 1);
		const name = Buffer.from(file.path, "utf8");
		if (name.length > 0xffff) throw new Error(`entry name too long: ${file.path}`);
		const { time, date } = dosDateTime(file.mtime);
		const header = Buffer.alloc(30 + name.length);
		header.writeUInt32LE(LOCAL_FILE_HEADER_SIGNATURE, 0);
		header.writeUInt16LE(VERSION_NEEDED, 4);
		header.writeUInt16LE(FLAG_DATA_DESCRIPTOR, 6);
		header.writeUInt16LE(STORE_METHOD, 8);
		header.writeUInt16LE(time, 10);
		header.writeUInt16LE(date, 12);
		header.writeUInt32LE(0, 14); // crc32 in descriptor
		header.writeUInt32LE(0, 18); // compressed size in descriptor
		header.writeUInt32LE(0, 22); // uncompressed size in descriptor
		header.writeUInt16LE(name.length, 26);
		header.writeUInt16LE(0, 28); // extra field length
		name.copy(header, 30);
		yield header;

		const entryOffset = offset;
		offset += header.length;
		const crc = new Crc32();
		let size = 0;
		for await (const chunk of file.read()) {
			if (chunk.length === 0) continue;
			crc.update(chunk);
			size += chunk.length;
			offset += chunk.length;
			yield chunk;
		}
		const digest = crc.digest();
		if (size > MAX_UINT32) throw new Error(`file too large for the store-only writer: ${file.path}`);
		const descriptor = Buffer.alloc(16);
		descriptor.writeUInt32LE(DATA_DESCRIPTOR_SIGNATURE, 0);
		descriptor.writeUInt32LE(digest, 4);
		descriptor.writeUInt32LE(size, 8);
		descriptor.writeUInt32LE(size, 12);
		yield descriptor;
		offset += descriptor.length;
		central.push({ name, crc: digest, size, offset: entryOffset, time, date });
	}

	const centralStart = offset;
	let centralSize = 0;
	for (const entry of central) {
		const record = Buffer.alloc(46 + entry.name.length);
		record.writeUInt32LE(CENTRAL_DIRECTORY_SIGNATURE, 0);
		record.writeUInt16LE(VERSION_MADE_BY, 4);
		record.writeUInt16LE(VERSION_NEEDED, 6);
		record.writeUInt16LE(FLAG_DATA_DESCRIPTOR, 8);
		record.writeUInt16LE(STORE_METHOD, 10);
		record.writeUInt16LE(entry.time, 12);
		record.writeUInt16LE(entry.date, 14);
		record.writeUInt32LE(entry.crc, 16);
		record.writeUInt32LE(entry.size, 20);
		record.writeUInt32LE(entry.size, 24);
		record.writeUInt16LE(entry.name.length, 28);
		record.writeUInt16LE(0, 30); // extra field length
		record.writeUInt16LE(0, 32); // comment length
		record.writeUInt16LE(0, 34); // disk number start
		record.writeUInt16LE(0, 36); // internal attributes
		record.writeUInt32LE((UNIX_FILE_MODE << 16) >>> 0, 38);
		record.writeUInt32LE(entry.offset, 42);
		entry.name.copy(record, 46);
		centralSize += record.length;
		offset += record.length;
		yield record;
	}
	if (centralSize > MAX_UINT32 || centralStart > MAX_UINT32) {
		throw new Error("archive too large for the store-only writer");
	}

	const end = Buffer.alloc(22);
	end.writeUInt32LE(END_OF_CENTRAL_DIRECTORY_SIGNATURE, 0);
	end.writeUInt16LE(0, 4); // this disk
	end.writeUInt16LE(0, 6); // disk with central directory
	end.writeUInt16LE(central.length, 8);
	end.writeUInt16LE(central.length, 10);
	end.writeUInt32LE(centralSize, 12);
	end.writeUInt32LE(centralStart, 16);
	end.writeUInt16LE(0, 20); // comment length
	yield end;
}

/** Readable wrapper around zipChunks for HTTP responses / file writes. */
export function createZipStream(files: AsyncIterable<ZipSourceFile>): Readable {
	return Readable.from(zipChunks(files), { objectMode: false });
}
