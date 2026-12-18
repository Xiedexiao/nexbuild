// Login / register page. Registration availability is driven by GET /public/config; fail-closed
// （config 不可达时视为关闭），关闭时注册入口整体隐藏。
import { LockOutlined, UserOutlined } from "@ant-design/icons";
import { Alert, Button, Form, Input, Tabs } from "antd";
import { useEffect, useState } from "react";
import { ApiError, api } from "../api/client";
import { isEmbed } from "../lib/embed";
import { ThemeToggle } from "../theme/theme-toggle";
import { useAuth } from "./auth";
import "./login.css";

interface PublicConfig {
	registrationEnabled: boolean;
	platformName: string;
}

export function LoginView() {
	const { login, register } = useAuth();
	const [mode, setMode] = useState<"login" | "register">("login");
	const [config, setConfig] = useState<PublicConfig | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		api<PublicConfig>("/public/config")
			.then(setConfig)
			.catch(() => setConfig({ registrationEnabled: false, platformName: "NexBuild" }));
	}, []);

	const onFinish = async (values: { username: string; password: string; displayName?: string }) => {
		setBusy(true);
		setError(null);
		try {
			if (mode === "login") await login(values.username, values.password);
			else await register(values.username, values.password, values.displayName);
		} catch (err) {
			setError(err instanceof ApiError ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const registrationEnabled = config?.registrationEnabled ?? false;
	const platformName = config?.platformName ?? "NexBuild";

	// 配置到达时若通道已关闭，把停留在注册态的表单切回登录。
	useEffect(() => {
		if (!registrationEnabled && mode === "register") setMode("login");
	}, [registrationEnabled, mode]);

	return (
		<div className={isEmbed() ? "nb-login nb-embed" : "nb-login"}>
			<div className="nb-login-theme">
				<ThemeToggle />
			</div>
			<main className="nb-login-stage">
				<section className="nb-login-card" aria-labelledby="nb-login-title">
					<div className="nb-login-brand">
						<div className="nb-login-mark" aria-hidden>
							<span className="nb-logo-dot" />
						</div>
						<div className="nb-login-eyebrow">AI 应用构建平台</div>
						<h1 className="nb-login-title" id="nb-login-title">
							{platformName}
						</h1>
						<p className="nb-login-tagline">描述需求，生成应用，然后预览、修改并发布。</p>
					</div>
					<Tabs
						activeKey={mode}
						centered
						onChange={(key) => {
							setMode(key as "login" | "register");
							setError(null);
						}}
						items={[
							{ key: "login", label: "登录" },
							// 嵌入适配：注册隐藏（桌面按工号自动建号）；注册通道关闭时同样整体隐藏入口。
							...(isEmbed() || !registrationEnabled ? [] : [{ key: "register", label: "注册" }]),
						]}
					/>
					{error !== null && <Alert className="nb-login-error" type="error" title={error} showIcon />}
					<Form layout="vertical" onFinish={onFinish} disabled={busy} requiredMark={false}>
						<Form.Item name="username" label="用户名" rules={[{ required: true, message: "请输入用户名" }]}>
							<Input prefix={<UserOutlined />} placeholder="请输入用户名" autoComplete="username" size="large" />
						</Form.Item>
						{mode === "register" && (
							<Form.Item name="displayName" label="显示名称（可选）">
								<Input prefix={<UserOutlined />} placeholder="其他用户看到的名称" size="large" />
							</Form.Item>
						)}
						<Form.Item
							name="password"
							label="密码"
							rules={
								mode === "register"
									? [{ required: true, min: 8, message: "密码至少 8 位" }]
									: [{ required: true, message: "请输入密码" }]
							}
						>
							<Input.Password
								prefix={<LockOutlined />}
								placeholder={mode === "register" ? "至少 8 位" : "请输入密码"}
								autoComplete={mode === "login" ? "current-password" : "new-password"}
								size="large"
							/>
						</Form.Item>
						<Button
							className="nb-login-submit"
							type="primary"
							htmlType="submit"
							block
							loading={busy}
							size="large"
						>
							{mode === "login" ? "登录" : "注册并登录"}
						</Button>
					</Form>
					<p className="nb-login-foot">
						{registrationEnabled
							? "登录后可管理自己的应用、会话和发布版本。"
							: "注册通道暂未开放，如需账号请联系平台管理员。"}
					</p>
				</section>
			</main>
		</div>
	);
}
