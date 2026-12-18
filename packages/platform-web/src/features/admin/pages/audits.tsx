// 审计日志：GET /admin/audits（limit/offset 分页）→ 表格（时间/操作人/action/资源/payload
// 展开行 JSON 预览）；筛选：action 关键字、actor（下拉选择用户 → actor_id）。
import type { AuditDto, UserDto } from "@nexbuild/platform-shared";
import type { TableColumnsType } from "antd";
import { Alert, Button, Card, Input, Select, Space, Table, Tag, Typography } from "antd";
import { useCallback, useEffect, useState } from "react";
import type { Page } from "../api";
import { fetchAudits, fetchUsers } from "../api";
import { formatDateTime, MONO_STYLE, serverPagination, useReportError } from "../shared";

/** resource_type 筛选建议值（审计词汇未在冻结契约中枚举；Select 提供常见资源类型）。 */
const RESOURCE_TYPE_OPTIONS = [
	"user",
	"provider",
	"model",
	"template",
	"settings",
	"release",
	"project",
	"conversation",
	"turn",
	"preview",
].map((value) => ({ value, label: value }));

export default function AuditsPage() {
	const report = useReportError();

	const [page, setPage] = useState<Page<AuditDto>>({ items: [], total: null });
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [limit, setLimit] = useState(20);
	const [offset, setOffset] = useState(0);
	const [reloadKey, setReloadKey] = useState(0);

	// committed filters (applied on search/reset); inputs are local state below
	const [actionFilter, setActionFilter] = useState("");
	const [actorFilter, setActorFilter] = useState<string | undefined>();
	const [resourceTypeFilter, setResourceTypeFilter] = useState<string | undefined>();
	const [actionInput, setActionInput] = useState("");
	const [users, setUsers] = useState<UserDto[]>([]);

	// Best-effort actor options: the filter degrades to "all" when the user list fails.
	useEffect(() => {
		let cancelled = false;
		fetchUsers({ limit: 200, offset: 0 })
			.then((result) => {
				if (!cancelled) setUsers(result.items);
			})
			.catch(() => {
				if (!cancelled) setUsers([]);
			});
		return () => {
			cancelled = true;
		};
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey 仅作手动刷新触发器，不在 effect 体内读取
	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		fetchAudits({ action: actionFilter, actorId: actorFilter, resourceType: resourceTypeFilter, limit, offset })
			.then((result) => {
				if (cancelled) return;
				setPage(result);
				setLoadError(null);
			})
			.catch((err) => {
				if (cancelled) return;
				setPage({ items: [], total: null });
				setLoadError(report(err));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [actionFilter, actorFilter, resourceTypeFilter, limit, offset, reloadKey, report]);

	const applyFilters = useCallback(() => {
		setActionFilter(actionInput.trim());
		setOffset(0);
		setReloadKey((key) => key + 1);
	}, [actionInput]);

	const resetFilters = useCallback(() => {
		setActionInput("");
		setActionFilter("");
		setActorFilter(undefined);
		setResourceTypeFilter(undefined);
		setOffset(0);
		setReloadKey((key) => key + 1);
	}, []);

	const columns: TableColumnsType<AuditDto> = [
		{ title: "时间", dataIndex: "createdAt", width: 180, render: formatDateTime },
		{
			title: "操作人",
			key: "actor",
			width: 160,
			ellipsis: true,
			render: (_, row) => row.actorName ?? row.actorId ?? <Typography.Text type="secondary">系统</Typography.Text>,
		},
		{
			title: "Action",
			dataIndex: "action",
			width: 220,
			render: (action: string) => <Tag color="geekblue">{action}</Tag>,
		},
		{
			title: "资源类型",
			dataIndex: "resourceType",
			width: 120,
			render: (value: string | null) => value ?? "—",
		},
		{
			title: "资源 ID",
			dataIndex: "resourceId",
			ellipsis: true,
			render: (value: string | null) =>
				value ? (
					<Typography.Text style={MONO_STYLE} copyable={{ text: value }} ellipsis>
						{value}
					</Typography.Text>
				) : (
					"—"
				),
		},
	];

	return (
		<Space direction="vertical" size={16} style={{ width: "100%" }}>
			<Card size="small">
				<Space wrap>
					<Input.Search
						placeholder="action 关键字，如 user.disable"
						allowClear
						style={{ width: 280 }}
						value={actionInput}
						onChange={(event) => setActionInput(event.target.value)}
						onSearch={applyFilters}
						enterButton="查询"
					/>
					<Select
						placeholder="操作人"
						allowClear
						showSearch
						optionFilterProp="label"
						style={{ width: 220 }}
						value={actorFilter}
						onChange={(value) => {
							setActorFilter(value);
							setOffset(0);
						}}
						options={users.map((user) => ({
							value: user.id,
							label: user.displayName ? `${user.displayName}（${user.username}）` : user.username,
						}))}
						notFoundContent="用户列表不可用"
					/>
					<Select
						placeholder="资源类型"
						allowClear
						style={{ width: 160 }}
						value={resourceTypeFilter}
						onChange={(value) => {
							setResourceTypeFilter(value);
							setOffset(0);
						}}
						options={RESOURCE_TYPE_OPTIONS}
					/>
					<Button onClick={resetFilters}>重置</Button>
				</Space>
			</Card>

			{loadError != null && (
				<Alert type="error" showIcon message="审计日志加载失败" description={loadError} closable />
			)}

			<Table<AuditDto>
				rowKey="id"
				size="middle"
				loading={loading}
				columns={columns}
				dataSource={page.items}
				scroll={{ x: 960 }}
				expandable={{
					expandedRowRender: (row) => (
						<pre style={{ ...MONO_STYLE, margin: 0, maxHeight: 320, overflow: "auto" }}>
							{JSON.stringify(row.payload ?? null, null, 2)}
						</pre>
					),
					rowExpandable: (row) => row.payload != null,
				}}
				pagination={serverPagination(page.total, offset, limit, page.items.length, (nextOffset, nextLimit) => {
					setLimit(nextLimit);
					setOffset(nextOffset);
				})}
			/>
		</Space>
	);
}
