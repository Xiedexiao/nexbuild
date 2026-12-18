// 底部 Composer（参考 §7.2）：多行输入（Enter 发送 / Shift+Enter 换行）；支持粘贴图片与上传文档附件，
// 与文字一起发送（≤4 张图、≤4 份文档）；左下：连接状态 + 当前轮状态；右下：模型选择 + 发送/停止按钮。
import {
	ArrowUpOutlined,
	CloseOutlined,
	DownOutlined,
	FileTextOutlined,
	LoadingOutlined,
	PaperClipOutlined,
} from "@ant-design/icons";
import type { ModelOptionDto } from "@nexbuild/platform-shared";
import { App, Button, Dropdown, Input, Tag, Tooltip } from "antd";
import type { ChangeEvent, ClipboardEvent, ComponentRef } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	type DocAttachment,
	fileToDocAttachment,
	isDocFile,
	MAX_DOC_BYTES,
	MAX_DOCS,
} from "../../../lib/doc-attachments";
import type { ConnectionPhase, RunState } from "./projection";

/** 一张待发送的粘贴图片：dataBase64 随消息提交，previewUrl 仅用于本地预览/待发送气泡。 */
export interface ComposerImage {
	mimeType: (typeof ALLOWED_IMAGE_MIME_VALUES)[number];
	dataBase64: string;
	previewUrl: string;
}

const MAX_IMAGES = 4;
/** 与 sendMessageRequest.images 校验一致：原始 base64 ≤ 6,000,000 字符（约 4.5MB 原始字节）。 */
const MAX_IMAGE_BYTES = 4_500_000;
const ALLOWED_IMAGE_MIME_VALUES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
const ALLOWED_IMAGE_MIME: ReadonlySet<string> = new Set(ALLOWED_IMAGE_MIME_VALUES);

/** File → ComposerImage：readAsDataURL 拿 base64（去 data: 前缀），objectURL 用于本地预览。 */
function fileToComposerImage(file: File): Promise<ComposerImage> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onerror = () => reject(reader.error ?? new Error("failed to read image"));
		reader.onload = () => {
			const result = String(reader.result);
			const comma = result.indexOf(",");
			if (comma === -1 || !ALLOWED_IMAGE_MIME.has(file.type)) {
				reject(new Error("unexpected data url"));
				return;
			}
			resolve({
				mimeType: file.type as ComposerImage["mimeType"],
				dataBase64: result.slice(comma + 1),
				previewUrl: URL.createObjectURL(file),
			});
		};
		reader.readAsDataURL(file);
	});
}

export interface ComposerProps {
	connection: ConnectionPhase;
	statusText: string;
	turnActive: boolean;
	currentTurnId: string | null;
	runState: RunState | null;
	models: ModelOptionDto[];
	activeModel: ModelOptionDto | null;
	pendingModel: ModelOptionDto | null;
	onSend: (content: string, images: ComposerImage[], docs: DocAttachment[]) => void;
	onStop: () => Promise<void> | void;
	onSelectModel: (modelId: string) => void;
}

const CONNECTION_LABEL: Record<ConnectionPhase, string> = {
	connecting: "连接中",
	open: "已连接",
	closed: "已断开",
	error: "连接异常",
};

export function Composer({
	connection,
	statusText,
	turnActive,
	currentTurnId,
	runState,
	models,
	activeModel,
	pendingModel,
	onSend,
	onStop,
	onSelectModel,
}: ComposerProps) {
	const { message } = App.useApp();
	const [text, setText] = useState("");
	const [images, setImages] = useState<ComposerImage[]>([]);
	const [docs, setDocs] = useState<DocAttachment[]>([]);
	const [stopping, setStopping] = useState(false);
	const inputRef = useRef<ComponentRef<typeof Input.TextArea>>(null);
	const docInputRef = useRef<HTMLInputElement>(null);
	// 卸载清理用：unmount 后 setState updater 不再执行，ref 是唯一可靠的对象持有方式。
	const imagesRef = useRef<ComposerImage[]>([]);
	useEffect(() => {
		imagesRef.current = images;
	}, [images]);
	// 预览报错「填入对话区反馈修复」：把错误报告追加进输入框并聚焦，用户补充说明后直接发送。
	useEffect(() => {
		const append = (event: Event) => {
			const detail = (event as CustomEvent<string>).detail;
			if (typeof detail !== "string" || detail === "") return;
			setText((prev) => (prev.trim() === "" ? detail : `${prev}\n\n${detail}`));
			inputRef.current?.focus();
		};
		window.addEventListener("nb-composer-append", append);
		return () => window.removeEventListener("nb-composer-append", append);
	}, []);
	useEffect(
		() => () => {
			for (const image of imagesRef.current) URL.revokeObjectURL(image.previewUrl);
		},
		[],
	);

	const removeImage = useCallback((previewUrl: string) => {
		URL.revokeObjectURL(previewUrl);
		setImages((prev) => prev.filter((image) => image.previewUrl !== previewUrl));
	}, []);

	const addImageFiles = useCallback(
		(files: File[]) => {
			void (async () => {
				const accepted: ComposerImage[] = [];
				let overflow = 0;
				for (const file of files) {
					if (!ALLOWED_IMAGE_MIME.has(file.type)) {
						message.warning(`不支持的图片格式：${file.type || "未知"}（仅支持 png/jpeg/webp/gif）`);
						continue;
					}
					if (file.size > MAX_IMAGE_BYTES) {
						message.warning(`图片超过 ${Math.round(MAX_IMAGE_BYTES / 1_000_000)}MB，已忽略`);
						continue;
					}
					if (accepted.length + 1 > MAX_IMAGES) {
						overflow += 1;
						continue;
					}
					accepted.push(await fileToComposerImage(file));
				}
				if (overflow > 0) message.warning(`一次最多附带 ${MAX_IMAGES} 张图片`);
				if (accepted.length > 0) setImages((prev) => [...prev, ...accepted].slice(0, MAX_IMAGES));
			})();
		},
		[message],
	);

	const addDocFiles = useCallback(
		(files: File[]) => {
			void (async () => {
				const accepted: DocAttachment[] = [];
				let overflow = 0;
				for (const file of files) {
					if (!isDocFile(file)) {
						message.warning(`不支持的文档格式：${file.name}（仅支持 txt / md / docx）`);
						continue;
					}
					if (file.size > MAX_DOC_BYTES) {
						message.warning(`文档超过 ${Math.round(MAX_DOC_BYTES / 1_000_000)}MB，已忽略：${file.name}`);
						continue;
					}
					if (docs.length + accepted.length + 1 > MAX_DOCS) {
						overflow += 1;
						continue;
					}
					accepted.push(await fileToDocAttachment(file));
				}
				if (overflow > 0) message.warning(`一次最多附带 ${MAX_DOCS} 份文档`);
				if (accepted.length > 0) setDocs((prev) => [...prev, ...accepted].slice(0, MAX_DOCS));
			})();
		},
		[message, docs.length],
	);

	// 图片粘贴：命中图片文件时接管剪贴板（阻止把文件名文本插入输入框）；文档文件同样接管；纯文本走默认。
	const handlePaste = useCallback(
		(event: ClipboardEvent<HTMLTextAreaElement>) => {
			const allFiles = Array.from(event.clipboardData?.files ?? []);
			const imageFiles = allFiles.filter((file) => file.type.startsWith("image/"));
			const docFiles = allFiles.filter((file) => !file.type.startsWith("image/") && isDocFile(file));
			if (imageFiles.length === 0 && docFiles.length === 0) return;
			event.preventDefault();
			if (imageFiles.length > 0) addImageFiles(imageFiles);
			if (docFiles.length > 0) addDocFiles(docFiles);
		},
		[addImageFiles, addDocFiles],
	);

	const onDocInputChange = useCallback(
		(event: ChangeEvent<HTMLInputElement>) => {
			const files = Array.from(event.target.files ?? []);
			if (files.length > 0) addDocFiles(files);
			event.target.value = ""; // 允许再次选择同一文件
		},
		[addDocFiles],
	);

	const removeDoc = useCallback((fileName: string) => {
		setDocs((prev) => prev.filter((doc) => doc.fileName !== fileName));
	}, []);

	const submit = useCallback(() => {
		const content = text.trim();
		if (content === "") return;
		// waiting_user：必须先答交互卡。running：文本立即 steer 引导当前生成（附件只能随新轮，先清空
		// 并提示）；queued：本轮尚未开跑，消息照常排队建新轮（附件随新轮生效）。
		if (turnActive && runState === "waiting_user") {
			message.warning("AI 正在等待你回答上方的问题，请先点选交互卡");
			return;
		}
		if (turnActive && runState === "running" && (images.length > 0 || docs.length > 0)) {
			message.warning("生成进行中仅支持文字引导；图片/文档请等本轮结束后随新消息发送");
			return;
		}
		setText("");
		setImages([]);
		setDocs([]);
		onSend(content, images, docs);
	}, [text, images, docs, turnActive, runState, onSend, message]);

	const stop = useCallback(async () => {
		setStopping(true);
		try {
			await onStop();
		} finally {
			setStopping(false);
		}
	}, [onStop]);

	const modelName = pendingModel?.displayName ?? activeModel?.displayName ?? models[0]?.displayName ?? "默认模型";
	// 停止键仅当输入框为空时显示：有文字时优先显示发送（生成中引导），清空后再停。
	const canStop = turnActive && currentTurnId !== null && text.trim() === "";
	const sendDisabled = text.trim() === "" || (turnActive && runState === "waiting_user");
	const connDotClass =
		connection === "open"
			? "open"
			: connection === "error"
				? "error"
				: connection === "connecting"
					? "connecting"
					: "";
	// 任务约定：仅当平台启用模型多于 1 个时提供选择器，否则只读展示当前模型名。
	const showPicker = models.length > 1;

	const modelMenuItems = models.map((model) => ({
		key: model.id,
		label: (
			<span>
				{model.displayName}
				<span style={{ color: "var(--nb-text-3)", fontSize: 11, marginLeft: 6 }}>{model.modelId}</span>
				{model.isDefault && (
					<Tag style={{ marginLeft: 6 }} color="blue">
						默认
					</Tag>
				)}
			</span>
		),
	}));

	return (
		<div className="nb-composer">
			<div className={`nb-composer-inner${turnActive ? " generating" : ""}`}>
				{images.length > 0 && (
					<div className="nb-composer-images">
						{images.map((image) => (
							<span key={image.previewUrl} className="nb-composer-image">
								<img src={image.previewUrl} alt="待发送图片" />
								<button
									type="button"
									className="nb-composer-image-remove"
									aria-label="移除图片"
									onClick={() => removeImage(image.previewUrl)}
								>
									<CloseOutlined />
								</button>
							</span>
						))}
					</div>
				)}
				{docs.length > 0 && (
					<div className="nb-composer-docs">
						{docs.map((doc) => (
							<span
								key={doc.fileName}
								className="nb-composer-doc"
								title={`${doc.fileName}（${Math.ceil(doc.size / 1024)}KB）`}
							>
								<FileTextOutlined className="nb-composer-doc-icon" />
								<span className="nb-composer-doc-name">{doc.fileName}</span>
								<button
									type="button"
									className="nb-composer-doc-remove"
									aria-label="移除文档"
									onClick={() => removeDoc(doc.fileName)}
								>
									<CloseOutlined />
								</button>
							</span>
						))}
					</div>
				)}
				<Input.TextArea
					ref={inputRef}
					value={text}
					onChange={(e) => setText(e.target.value)}
					onPaste={handlePaste}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
							e.preventDefault();
							submit();
						}
					}}
					placeholder={
						turnActive
							? runState === "running"
								? "生成进行中，输入文字可实时引导当前生成…"
								: runState === "waiting_user"
									? "请先回答上方的问题，或停止本轮…"
									: "本轮已排队，消息将作为下一轮继续引导…"
							: "描述你的需求，开始构建或继续完善应用…"
					}
					autoSize={{ minRows: 2, maxRows: 8 }}
					variant="borderless"
					maxLength={20000}
				/>
				<div className="nb-composer-bar">
					<span className="nb-composer-status">
						<span className={`nb-conn-dot ${connDotClass}`} title={`事件流：${CONNECTION_LABEL[connection]}`} />
						<span>{CONNECTION_LABEL[connection]}</span>
						<span style={{ color: "var(--nb-text-3)" }}>·</span>
						<span>{statusText}</span>
					</span>
					<span className="nb-composer-right">
						{pendingModel !== null && turnActive && <Tag color="orange">下一轮生效</Tag>}
						<input
							ref={docInputRef}
							type="file"
							accept=".txt,.md,.markdown,.docx"
							multiple
							hidden
							onChange={onDocInputChange}
						/>
						<Tooltip title="上传文档（txt / md / docx），内容会一并发给模型">
							<Button
								className="nb-doc-btn"
								type="text"
								size="small"
								icon={<PaperClipOutlined />}
								disabled={turnActive || docs.length >= MAX_DOCS}
								onClick={() => docInputRef.current?.click()}
								aria-label="上传文档"
							/>
						</Tooltip>
						{showPicker ? (
							<Dropdown
								trigger={["click"]}
								menu={{
									items: modelMenuItems,
									selectedKeys: activeModel !== null ? [activeModel.id] : [],
									onClick: ({ key }) => onSelectModel(key),
								}}
							>
								<Tooltip title="选择模型">
									<Button type="text" className="nb-model-picker" aria-label={`选择模型，当前${modelName}`}>
										<span className="nb-model-name">{modelName}</span>
										<DownOutlined style={{ fontSize: 9 }} />
									</Button>
								</Tooltip>
							</Dropdown>
						) : (
							<Tooltip title="由平台默认分配，暂无其他可选模型">
								<span className="nb-model-picker" style={{ cursor: "default" }}>
									<span className="nb-model-name">{modelName}</span>
								</span>
							</Tooltip>
						)}
						{canStop ? (
							<Tooltip title="停止本轮生成">
								{/* 原生按钮：停止键配色完全由自有 CSS 控制，避免 antd cssinjs 优先级覆盖。 */}
								<button
									type="button"
									className="nb-stop-btn"
									disabled={stopping}
									onClick={() => void stop()}
									aria-label="停止生成"
								>
									{stopping ? <LoadingOutlined spin /> : <span className="nb-stop-glyph" aria-hidden />}
								</button>
							</Tooltip>
						) : (
							<Tooltip title={sendDisabled ? (turnActive ? "生成进行中" : "输入内容后可发送") : "发送（Enter）"}>
								<Button
									className="nb-send-btn"
									type="primary"
									shape="circle"
									disabled={sendDisabled}
									icon={<ArrowUpOutlined />}
									onClick={submit}
									aria-label="发送"
								/>
							</Tooltip>
						)}
					</span>
				</div>
			</div>
			<div className="nb-composer-hint">
				<span>Enter 发送 · Shift + Enter 换行 · 支持粘贴图片与上传文档</span>
				{text.length > 18000 && (
					<span className="nb-composer-count">{text.length.toLocaleString("zh-CN")} / 20,000</span>
				)}
			</div>
		</div>
	);
}
