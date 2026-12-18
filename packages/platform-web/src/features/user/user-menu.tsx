import { DownOutlined, LogoutOutlined, SettingOutlined, UserOutlined } from "@ant-design/icons";
import { Avatar, Button, Dropdown, Tag } from "antd";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../../app/auth";

/** Shared account menu for the global header and the standalone workspace header. */
export function UserMenu() {
	const { user, logout } = useAuth();
	const navigate = useNavigate();
	const displayName = user?.displayName || user?.username || "用户";

	return (
		<Dropdown
			trigger={["click"]}
			placement="bottomRight"
			menu={{
				items: [
					{
						key: "user",
						disabled: true,
						label: (
							<span>
								{displayName}
								{user?.role === "admin" && (
									<Tag color="blue" style={{ marginLeft: 8 }}>
										管理员
									</Tag>
								)}
							</span>
						),
					},
					{ type: "divider" },
					...(user?.role === "admin"
						? [
								{
									key: "admin",
									icon: <SettingOutlined />,
									label: "管理台",
									onClick: () => navigate("/admin"),
								},
							]
						: []),
					{ key: "logout", icon: <LogoutOutlined />, label: "退出登录", onClick: logout },
				],
			}}
		>
			<Button type="text" className="nb-header-user" aria-label="用户菜单">
				<Avatar size={26} icon={<UserOutlined />} className="nb-user-avatar" />
				<span className="nb-header-user-name">{displayName}</span>
				<DownOutlined className="nb-header-user-chevron" />
			</Button>
		</Dropdown>
	);
}
