// 文档附件文本抽取（F8）：用户上传 txt/md/docx，抽取后的纯文本存入 nb_message_files
// 并由 worker 拼进引擎 prompt（需求说明等文档内容一起发给大模型）。
// txt/md 直接按 UTF-8 解码；docx 是 ZIP 包，用 JSZip 取 word/document.xml，段落边界
// （</w:p>）转换行、<w:tab/> 与表格单元格转制表，再剥掉全部 XML 标签并还原实体——
// 对需求文档这类纯文本场景足够可靠，避免引入重量级 docx 解析依赖。
import JSZip from "jszip";
import { ApiError } from "./errors.ts";

/** 单份文档抽取后的字符上限：需求文档极少超过，超出截断并标注，prompt 预算可控。 */
export const DOCUMENT_EXTRACT_MAX_CHARS = 100_000;

export interface ExtractedDocument {
	text: string;
	/** 原始文件字节数（抽取前），供 nb_message_files.bytes 展示。 */
	bytes: number;
	/** true = 超出上限被截断（尾部追加省略说明）。 */
	truncated: boolean;
}

export async function extractDocumentText(fileName: string, data: Buffer): Promise<ExtractedDocument> {
	const lower = fileName.toLowerCase();
	let text: string;
	if (lower.endsWith(".docx")) {
		text = await extractDocxText(data);
	} else if (lower.endsWith(".txt") || lower.endsWith(".md") || lower.endsWith(".markdown")) {
		text = data.toString("utf8").replace(/^\uFEFF/, "");
	} else {
		throw new Error(`不支持的文档格式：${fileName}（支持 txt / md / docx）`);
	}
	// 统一换行、去掉行尾空白；超长截断（尾部标注，让模型知道内容不完整）。
	text = text.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "");
	let truncated = false;
	if (text.length > DOCUMENT_EXTRACT_MAX_CHARS) {
		text = `${text.slice(0, DOCUMENT_EXTRACT_MAX_CHARS)}\n…（文档过长，已截断）`;
		truncated = true;
	}
	return { text, bytes: data.byteLength, truncated };
}

async function extractDocxText(data: Buffer): Promise<string> {
	let zip: JSZip;
	try {
		zip = await JSZip.loadAsync(data);
	} catch {
		throw new Error("docx 解析失败：文件不是有效的 Word 文档（.docx）");
	}
	const xml = (await zip.file("word/document.xml")?.async("string")) ?? undefined;
	if (xml === undefined) throw new Error("docx 解析失败：缺少 word/document.xml");
	const withBreaks = xml
		.replace(/<w:tab\b[^>]*\/>/g, "\t")
		.replace(/<w:br\b[^>]*\/>/g, "\n")
		.replace(/<\/w:p>/g, "\n")
		.replace(/<\/w:tc>/g, "\t");
	const text = withBreaks
		.replace(/<[^>]+>/g, "")
		// 实体还原顺序：&amp; 必须最后解码，避免 &amp;lt; 被双重还原成 "<"。
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
	return text.replace(/\n{3,}/g, "\n\n").trim();
}

/** 路由层入口：解 base64 → 逐份抽取；解析/格式失败转 4xx validation（不落 500）。 */
export async function extractUploadFiles(
	files: ReadonlyArray<{ fileName: string; dataBase64: string }>,
): Promise<Array<{ fileName: string; text: string; bytes: number }>> {
	return Promise.all(
		files.map(async (file) => {
			const data = Buffer.from(file.dataBase64, "base64");
			try {
				const extracted = await extractDocumentText(file.fileName, data);
				return { fileName: file.fileName, text: extracted.text, bytes: extracted.bytes };
			} catch (error) {
				throw ApiError.validation(error instanceof Error ? error.message : String(error));
			}
		}),
	);
}
