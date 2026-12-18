// 文档附件（F8）：把用户选择的 txt/md/docx 读成 raw base64 随请求提交（创建应用与对话消息共用）。
// 校验规则与 sendMessageRequest.files / createProjectRequest.files 一致：≤4 份、单份 ≤8MB 原始字节。

/** 与服务端 extractDocumentText 支持的扩展名一致。 */
export const DOC_EXTENSIONS = [".txt", ".md", ".markdown", ".docx"] as const;

export const MAX_DOCS = 4;
/** 服务端 base64 上限 11,000,000 字符 ≈ 8MB 原始字节，留余量。 */
export const MAX_DOC_BYTES = 8_000_000;

export interface DocAttachment {
	fileName: string;
	dataBase64: string;
	/** 原始字节数，仅用于本地待发送 chip 的体量提示。 */
	size: number;
}

export function isDocFile(file: File): boolean {
	const name = file.name.toLowerCase();
	return DOC_EXTENSIONS.some((ext) => name.endsWith(ext));
}

/** File → raw base64（readAsDataURL 去 data: 前缀）。 */
export function fileToDocAttachment(file: File): Promise<DocAttachment> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onerror = () => reject(reader.error ?? new Error("failed to read file"));
		reader.onload = () => {
			const result = String(reader.result);
			const comma = result.indexOf(",");
			if (comma === -1) {
				reject(new Error("unexpected data url"));
				return;
			}
			resolve({ fileName: file.name, dataBase64: result.slice(comma + 1), size: file.size });
		};
		reader.readAsDataURL(file);
	});
}
