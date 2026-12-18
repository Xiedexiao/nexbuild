// 模板效果预览：模板中心卡片用真实 HTML 示例页做缩略预览，详情弹窗可切换桌面/手机宽度查看。

import { ReloadOutlined, ThunderboltOutlined } from "@ant-design/icons";
import type { TemplateOptionDto } from "@nexbuild/platform-shared";
import { Button, Empty, Modal, Segmented, Tag } from "antd";
import { useEffect, useMemo, useRef, useState } from "react";
import { relUrl } from "../../lib/rel-url";

const PREVIEW_KEYS = new Set([
	"web-app",
	"fullstack-app",
	"react-fullstack",
	"react-design-editorial",
	"react-design-precise-ops",
	"react-design-analytics",
	"react-design-warm",
	"react-design-ink",
	"react-design-vibrant",
	"react-domain-kanban",
	"react-domain-crm",
	"react-domain-knowledge",
	"react-domain-dashboard",
	"react-domain-shop",
	"react-domain-booking",
	"react-shadcn-admin",
	"react-shadcn-dashboard",
	"react-shadcn-flow",
	"react-heroui-workspace",
	"react-heroui-shop",
	"react-heroui-booking",
]);

const CATEGORY_LABELS: Record<string, string> = {
	static: "静态站",
	fullstack: "全栈应用",
	design: "视觉风格",
	domain: "行业场景",
	shadcn: "Shadcn UI",
	heroui: "HeroUI",
};

export function hasTemplatePreview(templateKey: string): boolean {
	return PREVIEW_KEYS.has(templateKey);
}

function previewSrc(templateKey: string, bust = 0): string {
	const query = `key=${encodeURIComponent(templateKey)}${bust > 0 ? `&r=${bust}` : ""}`;
	return `${relUrl("template-previews/preview.html")}?${query}`;
}

/** Scaled live iframe cover that renders the template's real demo page at desktop width. */
export function TemplatePreviewCover({ templateKey }: { templateKey: string }) {
	const ref = useRef<HTMLDivElement>(null);
	const [scale, setScale] = useState(0.26);
	useEffect(() => {
		const element = ref.current;
		if (element === null) return;
		const update = () => {
			const width = element.clientWidth;
			if (width > 0) setScale(width / 1280);
		};
		update();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(update);
		observer.observe(element);
		return () => observer.disconnect();
	}, []);
	const src = useMemo(() => previewSrc(templateKey), [templateKey]);
	return (
		<div className="nb-template-preview-cover" ref={ref} aria-hidden>
			<iframe
				src={src}
				title="模板效果缩略预览"
				loading="lazy"
				tabIndex={-1}
				style={{
					width: 1280,
					height: 800,
					transform: `scale(${scale})`,
				}}
			/>
		</div>
	);
}

export function TemplatePreviewModal({
	template,
	open,
	onClose,
	onUse,
}: {
	template: TemplateOptionDto | null;
	open: boolean;
	onClose: () => void;
	onUse: (template: TemplateOptionDto) => void;
}) {
	const [device, setDevice] = useState<"desktop" | "mobile">("desktop");
	const [nonce, setNonce] = useState(0);
	useEffect(() => {
		if (open) setNonce(Date.now());
	}, [open]);
	if (template === null) return null;
	const previewable = hasTemplatePreview(template.key);
	const category = template.category ? (CATEGORY_LABELS[template.category] ?? template.category) : "";
	return (
		<Modal
			open={open}
			onCancel={onClose}
			footer={null}
			width={1120}
			style={{ top: 24, maxWidth: "calc(100vw - 24px)" }}
			title={
				<div className="nb-tpl-modal-title">
					<span>{template.name}</span>
					{category !== "" && <Tag color="blue">{category}</Tag>}
				</div>
			}
		>
			{template.description && <p className="nb-tpl-modal-desc">{template.description}</p>}
			{previewable ? (
				<>
					<div className="nb-tpl-modal-toolbar">
						<Segmented
							value={device}
							onChange={(value) => setDevice(value as "desktop" | "mobile")}
							options={[
								{ label: "桌面效果", value: "desktop" },
								{ label: "手机效果", value: "mobile" },
							]}
						/>
						<div className="nb-tpl-modal-toolbar-right">
							<Button icon={<ReloadOutlined />} onClick={() => setNonce(Date.now())}>
								刷新预览
							</Button>
							<Button type="primary" icon={<ThunderboltOutlined />} onClick={() => onUse(template)}>
								用此模板创建
							</Button>
						</div>
					</div>
					<div className={`nb-tpl-stage ${device}`}>
						<div className={device === "mobile" ? "nb-tpl-phone" : "nb-tpl-desktop"}>
							<iframe
								key={`${template.key}-${device}-${nonce}`}
								src={previewSrc(template.key, nonce)}
								title={`${template.name} 效果预览`}
							/>
						</div>
					</div>
					<div className="nb-tpl-modal-note">
						以上为模板对应的真实页面示例（与生成时使用的布局、排版、配色与组件语言一致）；实际生成会按你描述的业务内容替换示例数据与文案。
					</div>
				</>
			) : (
				<Empty description="该模板暂无演示预览，创建项目生成后即可查看实际效果">
					<Button type="primary" icon={<ThunderboltOutlined />} onClick={() => onUse(template)}>
						用此模板创建
					</Button>
				</Empty>
			)}
		</Modal>
	);
}
