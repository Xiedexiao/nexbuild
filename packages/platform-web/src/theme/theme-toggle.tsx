// Theme mode toggle: 跟随系统 / 浅色 / 深色, persisted via theme/mode.ts. Placed in the user
// topbar, the admin header and the login page corner. Text-only menu items (icon set varies
// across @ant-design/icons versions); the current choice carries a check mark.
import { BgColorsOutlined, CheckOutlined, DownOutlined } from "@ant-design/icons";
import { Button, Dropdown } from "antd";
import type { ThemeMode } from "./mode";
import { useThemeMode } from "./mode";

const MODE_LABELS: Record<ThemeMode, string> = {
	system: "跟随系统",
	light: "浅色",
	dark: "深色",
};

export function ThemeToggle({ className }: { className?: string }): React.JSX.Element {
	const { mode, effective, setMode } = useThemeMode();
	const items = (["system", "light", "dark"] as const).map((value) => ({
		key: value,
		label: MODE_LABELS[value],
		icon: mode === value ? <CheckOutlined /> : <span style={{ display: "inline-block", width: 14 }} />,
	}));
	return (
		<Dropdown
			trigger={["click"]}
			menu={{
				items,
				selectedKeys: [mode],
				onClick: ({ key }) => setMode(key as ThemeMode),
			}}
		>
			<Button
				type="text"
				size="small"
				className={className}
				icon={<BgColorsOutlined />}
				title={`主题：${MODE_LABELS[mode]}（当前${effective === "dark" ? "深色" : "浅色"}）`}
				aria-label="切换主题"
			>
				<span style={{ fontSize: 12 }}>{MODE_LABELS[mode]}</span>
				<DownOutlined style={{ fontSize: 9, color: "var(--nb-text-3)" }} />
			</Button>
		</Dropdown>
	);
}
