/* 模板效果预览：根据 ?key=<templateKey> 渲染对应模板风格的真实中文示例页面（纯前端、无外部依赖）。 */
(function () {
	const params = new URLSearchParams(window.location.search);
	const key = params.get("key") || "react-fullstack";
	const templates = buildTemplates();
	const t = templates[key] || templates["react-fullstack"];

	function esc(value) {
		return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
	}
	const chips = (items, activeIndex = 0) =>
		items.map((item, index) => `<span class="chip ${index === activeIndex ? "active" : ""}" data-action="chip">${esc(item)}</span>`).join("");
	const NAV_PATHS = [
		'<path d="M3 9.5 10 3l7 6.5V17a1 1 0 0 1-1 1h-4v-5H8v5H4a1 1 0 0 1-1-1Z" />',
		'<rect x="3" y="4" width="14" height="12" rx="2" /><path d="M7 8h6M7 11h4" />',
		'<circle cx="7.5" cy="7" r="2.2" /><path d="M3.5 16c.4-2.4 2-3.6 4-3.6s3.6 1.2 4 3.6" /><circle cx="14" cy="8" r="1.8" /><path d="M13.2 12.6c1.8.1 3 1.1 3.3 3" />',
		'<path d="M4 16V9M10 16V4M16 16v-5" />',
		'<path d="M10 3.5 12 7.5l4.4.6-3.2 3.1.8 4.4-4-2.1-4 2.1.8-4.4L3.6 8.1 8 7.5Z" />',
		'<circle cx="10" cy="10" r="2.6" /><path d="M10 3v2M10 15v2M3 10h2M15 10h2M5.1 5.1l1.4 1.4M13.5 13.5l1.4 1.4M14.9 5.1l-1.4 1.4M6.5 13.5l-1.4 1.4" />',
	];
	function navIcon(index) {
		return `<svg class="nav-ico" viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden>${NAV_PATHS[index % NAV_PATHS.length]}</svg>`;
	}

	const renderers = {
		editorial,
		knowledge,
		ops,
		analytics,
		warm,
		ink,
		vibrant,
		kanban,
		static: staticLanding,
	};
	const LAYOUT_STYLE = {
		editorial: "editorial",
		knowledge: "editorial",
		ops: "ops",
		analytics: "analytics",
		warm: "warm",
		ink: "ink",
		vibrant: "vibrant",
		kanban: "vibrant",
		static: "static",
	};
	const styleToken = LAYOUT_STYLE[t.layout] || (t.theme === "default" ? "ops" : t.theme);
	document.getElementById("app").innerHTML = `<div class="tpl theme-${esc(t.theme)} tpl-${esc(styleToken)}">${renderers[t.layout](t)}</div>`;
	bindInteractions();

	function bindInteractions() {
		document.addEventListener("click", (event) => {
			const target = event.target instanceof Element ? event.target.closest("[data-action='chip']") : null;
			if (!target) return;
			const group = target.parentElement;
			if (!group) return;
			for (const child of group.querySelectorAll("[data-action='chip']")) child.classList.remove("active");
			target.classList.add("active");
		});
	}

	function editorial(data) {
		return `
			<header class="ed-top">
				<div class="ed-brand">${esc(data.brand)}</div>
				<nav class="ed-nav">${data.nav.map((item, i) => `<span class="${i === 0 ? "active" : ""}">${esc(item)}</span>`).join("")}</nav>
				<div class="spacer"></div>
				<div class="search">搜索文档、标签或作者</div>
				<button class="btn btn-primary">${esc(data.cta)}</button>
			</header>
			<div class="ed-main">
				<div>
					<section class="ed-hero">
						<div class="eyebrow">${esc(data.kicker)}</div>
						<h1>${esc(data.heroTitle)}</h1>
						<p>${esc(data.heroDesc)}</p>
					</section>
					<div class="ed-list">
						${data.items
							.map(
								(item) => `
							<article class="ed-item">
								<div class="ed-item-meta"><span class="tag accent">${esc(item.tag)}</span><span>${esc(item.date)}</span><span>·</span><span>${esc(item.read)}</span></div>
								<h2>${esc(item.title)}</h2>
								<p>${esc(item.desc)}</p>
							</article>`,
							)
							.join("")}
					</div>
				</div>
				<aside>
					<div class="ed-aside">
						<h3>文档分类</h3>
						${data.aside.categories.map((row) => `<div class="row"><span>${esc(row.name)}</span><span class="muted">${esc(row.count)}</span></div>`).join("")}
					</div>
					<div class="ed-aside">
						<h3>常用标签</h3>
						<div class="tags">${data.aside.tags.map((tag) => `<span class="tag">${esc(tag)}</span>`).join("")}</div>
					</div>
					<div class="ed-aside">
						<h3>最近更新</h3>
						${data.aside.recent.map((row) => `<div class="row"><span>${esc(row.name)}</span><span class="muted">${esc(row.time)}</span></div>`).join("")}
					</div>
				</aside>
			</div>`;
	}

	function knowledge(data) {
		return `
			<header class="ed-top">
				<div class="ed-brand">${esc(data.brand)}</div>
				<nav class="ed-nav">${data.nav.map((item, i) => `<span class="${i === 0 ? "active" : ""}">${esc(item)}</span>`).join("")}</nav>
				<div class="spacer"></div>
				<span class="tag accent">编辑模式</span>
				<button class="btn btn-primary">${esc(data.cta)}</button>
			</header>
			<div class="ed-split">
				<aside class="ed-doclist">
					<div class="eyebrow">文档库 / 会议纪要</div>
					<div class="search">搜索文档或关键字</div>
					${data.docs
						.map(
							(doc) => `
						<div class="ed-doc ${doc.active ? "active" : ""}">
							<div class="t">${esc(doc.title)}</div>
							<div class="m">${esc(doc.meta)}</div>
						</div>`,
						)
						.join("")}
				</aside>
				<main class="ed-reader">
					<div class="eyebrow">${esc(data.reader.kicker)}</div>
					<h1>${esc(data.reader.title)}</h1>
					<div class="ed-item-meta">
						<span class="avatar a1">林</span><span>${esc(data.reader.author)}</span><span>·</span><span>${esc(data.reader.date)}</span><span>·</span><span>${esc(data.reader.read)}</span>
					</div>
					<div class="body">
						${data.reader.paragraphs.map((p) => `<p>${esc(p)}</p>`).join("")}
						<div class="callout">${esc(data.reader.callout)}</div>
						${data.reader.tail.map((p) => `<p>${esc(p)}</p>`).join("")}
					</div>
				</main>
			</div>`;
	}

	function ops(data) {
		const rowsHtml = data.rows
			.map(
				(row) => `
			<tr>
				${row.cells.map((cell, i) => `<td${i === 0 ? ' class="strong"' : ""}>${cell.html}</td>`).join("")}
			</tr>`,
			)
			.join("");
		return `
			<div class="ops-shell">
				<aside class="ops-side">
					<div class="ops-brand"><span class="ops-logo">${esc(data.logo)}</span>${esc(data.brand)}</div>
					${data.navGroups
						.map(
							(group) => `
						<div class="ops-group">${esc(group.label)}</div>
						${group.items
							.map(
								(item, itemIndex) => `<div class="ops-nav ${item.active ? "active" : ""}">${navIcon(itemIndex)}${esc(item.name)}</div>`,
							)
							.join("")}`,
						)
						.join("")}
					<div class="ops-side-foot"><span class="avatar a2">周</span><span>周明 · 运营管理员</span></div>
				</aside>
				<div class="ops-main">
					<header class="ops-top">
						<span class="crumbs">${esc(data.breadcrumb)}</span>
						<div class="search">${esc(data.searchHint)}</div>
						<button class="btn btn-sm">导出</button>
					</header>
					<div class="ops-content">
						<div class="ops-head">
							<div><h1>${esc(data.title)}</h1><p>${esc(data.desc)}</p></div>
							<div class="actions"><button class="btn btn-sm">批量操作</button><button class="btn btn-primary btn-sm">${esc(data.primaryAction)}</button></div>
						</div>
						<div class="ops-kpis">
							${data.kpis
								.map(
									(kpi) => `
								<div class="panel ops-kpi">
									<div class="label">${esc(kpi.label)}</div>
									<div class="value mono">${esc(kpi.value)}</div>
									<div class="delta ${kpi.down ? "down" : ""}">${esc(kpi.delta)}</div>
								</div>`,
								)
								.join("")}
						</div>
						<section class="panel">
							<div class="ops-toolbar">
								${chips(data.filters)}
								<div class="search">筛选当前列表…</div>
							</div>
							<div class="ops-table-wrap">
								<table>
									<thead><tr>${data.columns.map((col) => `<th>${esc(col)}</th>`).join("")}</tr></thead>
									<tbody>${rowsHtml}</tbody>
								</table>
							</div>
						</section>
						<div class="ops-foot"><span>共 ${data.total} 条记录</span><span>每页 10 条 · 第 1 / 8 页</span></div>
					</div>
				</div>
			</div>`;
	}

	function analytics(data) {
		return `
			<div class="an-shell">
				<aside class="an-side">
					<div class="an-brand"><span class="an-logo"></span>${esc(data.brand)}</div>
					${data.nav
						.map((item, i) => `<div class="an-nav ${i === 0 ? "active" : ""}">${navIcon(i)}${esc(item)}</div>`)
						.join("")}
				</aside>
				<div class="an-main">
					<div class="an-top">
						<div><h1>${esc(data.title)}</h1><p>${esc(data.desc)}</p></div>
						<div class="actions">${chips(data.ranges)}<button class="btn btn-sm">刷新</button></div>
					</div>
					<div class="an-kpis">
						${data.kpis
							.map(
								(kpi) => `
							<div class="panel an-kpi">
								<div class="label"><span>${esc(kpi.label)}</span><span>${esc(kpi.hint || "近 24h")}</span></div>
								<div class="value mono">${esc(kpi.value)}</div>
								<div class="delta ${kpi.down ? "down" : ""} mono">${esc(kpi.delta)}</div>
							</div>`,
							)
							.join("")}
					</div>
					<div class="an-grid">
						<div class="panel an-chart">
							<h3>${esc(data.lineTitle)}<span>${esc(data.lineHint)}</span></h3>
							<svg viewBox="0 0 520 160" width="100%" height="170" role="img" aria-label="趋势图">
								<defs>
									<linearGradient id="area" x1="0" y1="0" x2="0" y2="1">
										<stop offset="0%" style="stop-color: var(--t-accent)" stop-opacity="0.28" />
										<stop offset="100%" style="stop-color: var(--t-accent)" stop-opacity="0" />
									</linearGradient>
								</defs>
								<g stroke="var(--t-border-soft)" stroke-width="1">
									<line x1="0" y1="32" x2="520" y2="32" /><line x1="0" y1="72" x2="520" y2="72" /><line x1="0" y1="112" x2="520" y2="112" /><line x1="0" y1="150" x2="520" y2="150" />
								</g>
								<path d="M0,118 C48,104 62,72 106,84 C150,96 164,54 212,62 C260,70 276,38 322,48 C368,58 382,26 430,32 C470,37 492,22 520,18 L520,160 L0,160 Z" fill="url(#area)" />
								<path d="M0,118 C48,104 62,72 106,84 C150,96 164,54 212,62 C260,70 276,38 322,48 C368,58 382,26 430,32 C470,37 492,22 520,18" fill="none" stroke="var(--t-accent)" stroke-width="2.5" stroke-linecap="round" />
								<circle cx="430" cy="32" r="4" fill="var(--t-accent)" />
							</svg>
						</div>
						<div class="panel an-chart">
							<h3>${esc(data.barTitle)}<span>${esc(data.barHint)}</span></h3>
							<div class="bars">
								${data.bars
									.map((bar) => `<div class="bar-col"><div class="bar" style="height:${bar.height}%"></div><span>${esc(bar.label)}</span></div>`)
									.join("")}
							</div>
						</div>
					</div>
					<div class="an-split">
						<div class="panel an-list">
							<h3>${esc(data.listTitle)}</h3>
							${data.rows
								.map(
									(row) => `<div class="an-row"><span>${esc(row.name)}</span><span class="mono">${esc(row.value)}</span><span class="time">${esc(row.meta)}</span></div>`,
								)
								.join("")}
						</div>
						<div class="panel an-list">
							<h3>${esc(data.alertTitle)}</h3>
							${data.alerts
								.map(
									(alert) => `<div class="an-row"><span class="dot ${alert.tone}"></span><span>${esc(alert.text)}</span><span class="time">${esc(alert.time)}</span></div>`,
								)
								.join("")}
						</div>
					</div>
				</div>
			</div>`;
	}

	function warm(data) {
		return `
			<header class="wm-top">
				<div class="wm-brand">${esc(data.brand)}</div>
				<nav class="wm-nav">${data.nav.map((item, i) => `<span class="${i === 0 ? "active" : ""}">${esc(item)}</span>`).join("")}</nav>
				<div class="spacer"></div>
				<div class="search">搜索${esc(data.searchNoun)}</div>
				<span class="avatar a2 lg">林</span>
			</header>
			<div class="wm-main">
				<section class="wm-hero">
					<div class="wm-welcome">
						<div class="eyebrow">${esc(data.eyebrow)}</div>
						<h1>${esc(data.heroTitle)}</h1>
						<p>${esc(data.heroDesc)}</p>
						<button class="btn btn-primary">${esc(data.cta)}</button>
					</div>
					<div class="wm-featured">
						<span class="wm-badge">${esc(data.featured.badge)}</span>
						<div><h3>${esc(data.featured.title)}</h3><p>${esc(data.featured.desc)}</p></div>
						<div class="meta"><span class="avatar a3">陈</span><span>${esc(data.featured.meta)}</span></div>
					</div>
				</section>
				<div class="wm-chips">${chips(data.chips, 0)}</div>
				<div class="wm-grid">
					${data.cards
						.map(
							(card) => `
						<article class="wm-card clickable">
							<div class="wm-cover ${card.tone}"><span class="tag">${esc(card.label)}</span></div>
							<div class="wm-card-body">
								<h3>${esc(card.title)}</h3>
								<p>${esc(card.desc)}</p>
								<div class="wm-card-meta"><span>${esc(card.metaLeft)}</span><span>${esc(card.metaRight)}</span></div>
							</div>
						</article>`,
						)
						.join("")}
				</div>
			</div>`;
	}

	function ink(data) {
		if (data.kind === "booking") {
			return `
				<div class="ink-shell">
					<aside class="ink-side">
						<div class="ink-brand">${esc(data.brand)}</div>
						${data.nav.map((item, i) => `<div class="ink-nav ${i === 0 ? "active" : ""}"><span class="dot"></span>${esc(item)}</div>`).join("")}
					</aside>
					<main class="ink-main">
						<div class="ink-head">
							<h1>${esc(data.title)}</h1><span class="count">${esc(data.count)}</span>
							<div class="actions"><button class="btn btn-sm">切换日期</button><button class="btn btn-primary btn-sm">新建预约</button></div>
						</div>
						<div class="eyebrow">选择时段</div>
						<div class="ink-slots">${data.slots.map((slot, i) => `<div class="ink-slot ${i === 1 ? "active" : ""}" data-action="chip">${esc(slot.time)}<small>${esc(slot.state)}</small></div>`).join("")}</div>
						<div class="ink-list">
							${data.appointments
								.map(
									(item) => `
								<div class="ink-task ${item.done ? "done" : ""}">
									<span class="box"></span>
									<div>
										<div class="title">${esc(item.title)}</div>
										<div class="meta"><span>${esc(item.time)}</span><span>${esc(item.service)}</span><span>${esc(item.staff)}</span></div>
									</div>
									<span class="tag ${item.tone}" style="margin-left:auto">${esc(item.state)}</span>
								</div>`,
								)
								.join("")}
						</div>
						<div class="ink-note"><h3>今日备注</h3><p>${esc(data.note)}</p></div>
					</main>
				</div>`;
		}
		return `
			<div class="ink-shell">
				<aside class="ink-side">
					<div class="ink-brand">${esc(data.brand)}</div>
					${data.nav.map((item, i) => `<div class="ink-nav ${i === 0 ? "active" : ""}"><span class="dot"></span>${esc(item)}</div>`).join("")}
				</aside>
				<main class="ink-main">
					<div class="ink-head">
						<h1>${esc(data.title)}</h1><span class="count">${esc(data.count)}</span>
						<div class="actions"><button class="btn btn-ghost btn-sm">筛选</button><button class="btn btn-primary btn-sm">新建</button></div>
					</div>
					<div class="ink-search">搜索任务、标签或备注</div>
					<div class="ink-list">
						${data.tasks
							.map(
								(task) => `
							<div class="ink-task ${task.done ? "done" : ""}" data-action="chip">
								<span class="box"></span>
								<div>
									<div class="title">${esc(task.title)}</div>
									<div class="meta"><span>${esc(task.tag)}</span><span>${esc(task.time)}</span><span>${esc(task.note || "")}</span></div>
								</div>
							</div>`,
							)
							.join("")}
					</div>
					<div class="ink-note"><h3>今日笔记</h3><p>${esc(data.note)}</p></div>
				</main>
			</div>`;
	}

	function vibrant(data) {
		return `
			<div class="vb-shell">
				<aside class="vb-side">
					<div class="vb-brand"><span class="vb-logo"></span>${esc(data.brand)}</div>
					${data.nav.map((item, i) => `<div class="vb-nav ${i === 0 ? "active" : ""}">${navIcon(i)}${esc(item)}</div>`).join("")}
				</aside>
				<div class="vb-main">
					<div class="vb-top">
						<div><h1>${esc(data.title)}</h1><p>${esc(data.desc)}</p></div>
						<div class="actions">
							<span class="avatars"><span class="avatar a1">陈</span><span class="avatar a2">周</span><span class="avatar a3">林</span><span class="avatar a4">许</span></span>
							<button class="btn btn-primary btn-sm">${esc(data.cta)}</button>
						</div>
					</div>
					<div class="vb-stat-row">
						${data.stats.map((stat) => `<div class="vb-stat"><div class="label">${esc(stat.label)}</div><div class="value mono">${esc(stat.value)}</div></div>`).join("")}
					</div>
					<div class="vb-grid2">
						<div class="panel vb-panel">
							<h3>${esc(data.panelTitle)}</h3>
							${data.projects
								.map(
									(project) => `
								<div style="padding:10px 0;border-bottom:1px solid var(--t-border-soft)">
									<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
										<span style="font-weight:600">${esc(project.name)}</span>
										<span class="tag accent">${esc(project.state)}</span>
									</div>
									<div class="vb-progress"><span style="width:${project.progress}%"></span></div>
									<div style="display:flex;justify-content:space-between;color:var(--t-text-3);font-size:12px"><span>${esc(project.meta)}</span><span>${project.progress}%</span></div>
								</div>`,
								)
								.join("")}
						</div>
						<div class="panel vb-panel">
							<h3>${esc(data.activityTitle)}</h3>
							${data.activities
								.map(
									(item) => `<div class="vb-activity"><span class="avatar ${item.tone}">${esc(item.who.slice(0, 1))}</span><div><b>${esc(item.who)}</b> ${esc(item.what)}<div class="muted" style="font-size:12px;margin-top:2px">${esc(item.time)}</div></div></div>`,
								)
								.join("")}
						</div>
					</div>
				</div>
			</div>`;
	}

	function kanban(data) {
		return `
			<div class="vb-shell">
				<aside class="vb-side">
					<div class="vb-brand"><span class="vb-logo"></span>${esc(data.brand)}</div>
					${data.nav.map((item, i) => `<div class="vb-nav ${i === 0 ? "active" : ""}">${navIcon(i)}${esc(item)}</div>`).join("")}
				</aside>
				<div class="vb-main">
					<div class="vb-top">
						<div><h1>${esc(data.title)}</h1><p>${esc(data.desc)}</p></div>
						<div class="actions">
							<span class="avatars"><span class="avatar a1">陈</span><span class="avatar a2">周</span><span class="avatar a3">林</span></span>
							<button class="btn btn-sm">筛选</button>
							<button class="btn btn-primary btn-sm">新建任务</button>
						</div>
					</div>
					<div class="vb-board">
						${data.columns
							.map(
								(column) => `
							<div class="vb-col">
								<div class="vb-col-head"><span>${esc(column.name)}</span><span class="n">${column.cards.length}</span></div>
								${column.cards
									.map(
										(card) => `
									<div class="vb-card clickable">
										<div style="display:flex;gap:6px;margin-bottom:8px"><span class="tag accent">${esc(card.tag)}</span>${card.priority ? `<span class="tag ${card.priority === "高" ? "danger" : "warning"}">${esc(card.priority)}</span>` : ""}</div>
										<div class="title">${esc(card.title)}</div>
										<div class="desc">${esc(card.desc)}</div>
										${card.progress !== undefined ? `<div class="vb-progress"><span style="width:${card.progress}%"></span></div>` : ""}
										<div class="foot">
											<span class="avatars"><span class="avatar ${card.tone}">${esc(card.owner.slice(0, 1))}</span></span>
											<span class="muted" style="font-size:12px">${esc(card.meta)}</span>
										</div>
									</div>`,
									)
									.join("")}
							</div>`,
							)
							.join("")}
					</div>
				</div>
			</div>`;
	}

	function staticLanding(data) {
		return `
			<header class="st-nav">
				<div class="st-brand"><span class="st-mark"></span>${esc(data.brand)}</div>
				<nav class="links">${data.nav.map((item) => `<span>${esc(item)}</span>`).join("")}</nav>
				<div class="spacer"></div>
				<button class="btn btn-sm">登录</button>
				<button class="btn btn-primary btn-sm">${esc(data.cta)}</button>
			</header>
			<section class="st-hero">
				<div>
					<div class="eyebrow">${esc(data.kicker)}</div>
					<h1>${esc(data.heroTitle)}</h1>
					<p>${esc(data.heroDesc)}</p>
					<div class="st-cta"><button class="btn btn-primary">${esc(data.cta)}</button><button class="btn">查看示例</button></div>
				</div>
				<div class="st-preview">
					<div class="row"><span class="avatar a1">活</span><div style="flex:1"><div style="font-weight:600">${esc(data.previewTitle)}</div><div class="muted" style="font-size:12px">${esc(data.previewSub)}</div></div><span class="tag success">报名中</span></div>
					<div class="bar" style="width:84%;margin-bottom:9px"></div>
					<div class="bar" style="width:62%;margin-bottom:18px"></div>
					${data.previewRows
						.map(
							(row) => `<div class="row"><span class="dot" style="flex:0 0 auto"></span><span style="font-size:13px;color:var(--t-text-2)">${esc(row)}</span></div>`,
						)
						.join("")}
					<button class="btn btn-primary" style="width:100%;justify-content:center">立即报名</button>
				</div>
			</section>
			<section class="st-cards">
				${data.features
					.map(
						(feature) => `
					<div class="st-card">
						<div class="ico"></div>
						<h3>${esc(feature.title)}</h3>
						<p>${esc(feature.desc)}</p>
					</div>`,
					)
					.join("")}
			</section>`;
	}

	function opsRow(cells) {
		return cells.map((cell) => (typeof cell === "string" ? { html: esc(cell) } : cell));
	}

	function buildTemplates() {
		const avatarCell = (name, tone) => ({
			html: `<span class="cell-user"><span class="avatar ${tone}">${esc(name.slice(0, 1))}</span><span>${esc(name)}</span></span>`,
		});
		const tagCell = (text, tone) => ({ html: `<span class="tag ${tone}">${esc(text)}</span>` });

		return {
			"web-app": {
				theme: "static",
				layout: "static",
				brand: "拾光 · 活动报名",
				nav: ["发现活动", "我的报名", "主办方"],
				kicker: "单页静态应用 · 开箱即用",
				heroTitle: "把每一次活动，变成值得记住的体验",
				heroDesc: "面向小型活动与社群运营的报名页：展示活动信息、收集报名、查看名单，无需部署后端。",
				cta: "创建活动",
				previewTitle: "周末城市漫步 · 老街摄影",
				previewSub: "12 月 21 日周六 14:00 · 12 / 24 人已报名",
				previewRows: ["活动流程与集合地点一目了然", "报名信息本地保存，随时导出名单", "窄屏适配，分享到群里也能直接打开"],
				features: [
					{ title: "清晰的活动首屏", desc: "标题、时间、地点与报名按钮层级明确，访客三秒内知道这是什么。" },
					{ title: "轻量报名流程", desc: "姓名、联系方式与备注即可完成报名，适合微信社群传播。" },
					{ title: "主办方名单管理", desc: "内置本地数据存储，可查看与导出已报名成员。" },
				],
			},
			"fullstack-app": {
				theme: "default",
				layout: "ops",
				logo: "轻",
				brand: "轻舟业务台",
				breadcrumb: "工作台 / 订单管理",
				searchHint: "搜索订单号、客户或商品",
				navGroups: [
					{ label: "业务", items: [{ name: "概览" }, { name: "订单管理", active: true }, { name: "客户档案" }] },
					{ label: "运营", items: [{ name: "商品维护" }, { name: "数据报表" }] },
				],
				title: "订单管理",
				desc: "集中处理订单状态、履约进度与售后记录",
				primaryAction: "新建订单",
				kpis: [
					{ label: "今日订单", value: "128", delta: "+12.4% 较昨日" },
					{ label: "待发货", value: "26", delta: "-6 单" },
					{ label: "成交金额", value: "¥ 42,860", delta: "+8.1%" },
					{ label: "售后率", value: "1.8%", delta: "-0.4%", down: true },
				],
				filters: ["全部", "待付款", "待发货", "已完成", "已取消"],
				columns: ["订单号", "客户", "金额", "状态", "下单时间"],
				total: 86,
				rows: [
					{ cells: opsRow(["#20261216-0821", avatarCell("陈默", "a1"), "¥ 1,280.00", tagCell("待发货", "warning"), "今天 10:24"]) },
					{ cells: opsRow(["#20261216-0798", avatarCell("林夏", "a2"), "¥ 356.00", tagCell("已完成", "success"), "今天 09:12"]) },
					{ cells: opsRow(["#20261215-0751", avatarCell("周予", "a3"), "¥ 2,199.00", tagCell("待付款", "accent"), "昨天 18:40"]) },
					{ cells: opsRow(["#20261215-0732", avatarCell("许言", "a4"), "¥ 89.00", tagCell("已完成", "success"), "昨天 15:08"]) },
					{ cells: opsRow(["#20261215-0710", avatarCell("宋川", "a5"), "¥ 642.00", tagCell("已取消", "danger"), "昨天 11:55"]) },
				],
			},
			"react-fullstack": {
				theme: "ops",
				layout: "ops",
				logo: "任",
				brand: "任务协作台",
				breadcrumb: "工作空间 / 任务中心",
				searchHint: "搜索任务、负责人或标签",
				navGroups: [
					{ label: "工作空间", items: [{ name: "概览" }, { name: "任务中心", active: true }, { name: "项目列表" }] },
					{ label: "视图", items: [{ name: "我的待办" }, { name: "已完成" }, { name: "归档" }] },
				],
				title: "任务中心",
				desc: "查看团队任务进度、优先级与截止时间",
				primaryAction: "新建任务",
				kpis: [
					{ label: "进行中", value: "18", delta: "+3 本周新增" },
					{ label: "今日到期", value: "4", delta: "2 项已完成" },
					{ label: "已完成", value: "126", delta: "+14 本周" },
					{ label: "准时完成率", value: "92%", delta: "+4.2%" },
				],
				filters: ["全部任务", "我负责的", "高优先级", "今天到期"],
				columns: ["任务", "负责人", "优先级", "状态", "截止时间"],
				total: 64,
				rows: [
					{ cells: opsRow([{ html: "<span class=\"strong\">整理 12 月产品评审反馈</span>" }, avatarCell("陈默", "a1"), tagCell("高", "danger"), tagCell("进行中", "accent"), "今天 18:00"]) },
					{ cells: opsRow(["更新客户 onboarding 清单", avatarCell("林夏", "a2"), tagCell("中", "warning"), tagCell("待开始", "warning"), "明天 12:00"]) },
					{ cells: opsRow(["修复导出报表字段缺失", avatarCell("周予", "a3"), tagCell("高", "danger"), tagCell("已完成", "success"), "今天 10:30"]) },
					{ cells: opsRow(["整理周会纪要并同步团队", avatarCell("许言", "a4"), tagCell("低", "accent"), tagCell("已完成", "success"), "今天 09:00"]) },
					{ cells: opsRow(["设计下季度增长实验方案", avatarCell("宋川", "a5"), tagCell("中", "warning"), tagCell("进行中", "accent"), "12-22"]) },
				],
			},
			"react-design-editorial": {
				theme: "editorial",
				layout: "editorial",
				brand: "云栖文档",
				nav: ["首页", "文档库", "会议纪要", "团队"],
				cta: "新建文档",
				kicker: "编辑纸感 · 内容与阅读",
				heroTitle: "让团队知识，有处安放",
				heroDesc: "用清晰的目录、衬线标题与舒适行宽组织会议纪要、方案与复盘，让重要内容更容易被读完。",
				items: [
					{ tag: "产品复盘", date: "12 月 16 日", read: "阅读 6 分钟", title: "从 0 到 1 的用户访谈方法：一份可复用的问题清单", desc: "访谈不是聊天。先设定假设与决策目标，再用结构化问题避免引导用户，并在当天整理出可行动的结论。" },
					{ tag: "团队协作", date: "12 月 12 日", read: "阅读 4 分钟", title: "周会不再冗长：用「决议 / 待办 / 风险」三段式记录", desc: "把会议纪要固定成三个区块，明确每项待办的负责人与截止时间，会议长度缩短一半。" },
					{ tag: "设计规范", date: "12 月 09 日", read: "阅读 5 分钟", title: "中文长文排版指南：字阶、行高与段落节奏", desc: "正文 15–16px、行高 1.75、每行 30–38 个汉字，是移动端与桌面端都舒适的阅读区间。" },
					{ tag: "新手指南", date: "12 月 03 日", read: "阅读 3 分钟", title: "如何把零散笔记整理成可检索的知识库", desc: "先有稳定的分类，再维护少量高频标签；每周固定 15 分钟归档一次，比追求完美结构更重要。" },
				],
				aside: {
					categories: [{ name: "产品与设计", count: "12" }, { name: "会议纪要", count: "28" }, { name: "技术文档", count: "9" }, { name: "团队制度", count: "6" }],
					tags: ["用户研究", "复盘", "排版", "流程", "写作", "协作"],
					recent: [{ name: "12 月产品评审纪要", time: "2 小时前" }, { name: "知识库迁移清单", time: "昨天" }, { name: "设计系统 v2 说明", time: "12-14" }],
				},
			},
			"react-design-precise-ops": {
				theme: "ops",
				layout: "ops",
				logo: "衡",
				brand: "衡石运营台",
				breadcrumb: "运营中心 / 工单管理",
				searchHint: "搜索工单、客户或负责人",
				navGroups: [
					{ label: "运营", items: [{ name: "工作台" }, { name: "工单管理", active: true }, { name: "客户管理" }, { name: "数据报表" }] },
					{ label: "系统", items: [{ name: "成员与权限" }, { name: "操作日志" }] },
				],
				title: "工单中心",
				desc: "跟进待处理工单、响应时效与客户满意度",
				primaryAction: "新建工单",
				kpis: [
					{ label: "待处理工单", value: "128", delta: "-12 较昨日" },
					{ label: "今日新增", value: "36", delta: "+8.6%" },
					{ label: "平均响应时长", value: "8m 24s", delta: "-1m 10s" },
					{ label: "客户满意度", value: "96.4%", delta: "+1.2%" },
				],
				filters: ["全部", "待分配", "处理中", "待客户确认", "已挂起"],
				columns: ["工单", "客户", "负责人", "状态", "更新时间"],
				total: 128,
				rows: [
					{ cells: opsRow(["#TK-4821 导出报表数据缺少字段", avatarCell("星河零售", "a1"), avatarCell("周明", "a3"), tagCell("处理中", "accent"), "3 分钟前"]) },
					{ cells: opsRow(["#TK-4817 无法接收短信验证码", avatarCell("云杉教育", "a2"), avatarCell("许言", "a4"), tagCell("待分配", "warning"), "12 分钟前"]) },
					{ cells: opsRow(["#TK-4809 历史订单状态显示异常", avatarCell("禾木家居", "a5"), avatarCell("林夏", "a2"), tagCell("待客户确认", "success"), "26 分钟前"]) },
					{ cells: opsRow(["#TK-4802 批量导入进度卡在 80%", avatarCell("远山文旅", "a1"), avatarCell("陈默", "a1"), tagCell("处理中", "accent"), "1 小时前"]) },
					{ cells: opsRow(["#TK-4795 账号权限申请未生效", avatarCell("青禾社区", "a4"), avatarCell("周明", "a3"), tagCell("已挂起", "danger"), "2 小时前"]) },
				],
			},
			"react-design-analytics": {
				theme: "analytics",
				layout: "analytics",
				brand: "潮汐数据台",
				nav: ["实时概览", "应用监控", "告警中心", "日志检索", "报表"],
				title: "实时监控总览",
				desc: "近 24 小时平台运行状态与关键指标",
				ranges: ["24 小时", "7 天", "30 天"],
				kpis: [
					{ label: "今日请求数", value: "1.28M", delta: "+12.4%" },
					{ label: "接口成功率", value: "99.94%", delta: "+0.08%" },
					{ label: "平均响应延迟", value: "142ms", delta: "-18ms" },
					{ label: "活跃应用", value: "86", delta: "+5 本周" },
				],
				lineTitle: "请求量趋势",
				lineHint: "按小时聚合",
				barTitle: "接口耗时分布",
				barHint: "< 200ms 占 82%",
				bars: [
					{ label: "0-50", height: 48 },
					{ label: "50-100", height: 72 },
					{ label: "100-200", height: 92 },
					{ label: "200-500", height: 58 },
					{ label: "500-1s", height: 34 },
					{ label: ">1s", height: 16 },
				],
				listTitle: "访问量 Top 接口",
				rows: [
					{ name: "GET /api/tasks", value: "328,120", meta: "avg 86ms" },
					{ name: "GET /api/orders", value: "186,430", meta: "avg 112ms" },
					{ name: "POST /api/auth/login", value: "92,860", meta: "avg 168ms" },
					{ name: "GET /api/dashboard/stats", value: "64,210", meta: "avg 94ms" },
				],
				alertTitle: "实时告警",
				alerts: [
					{ tone: "warn", text: "/api/reports 响应延迟升高至 820ms", time: "3 分钟前" },
					{ tone: "danger", text: "应用「客户中心」出现 3 次 5xx 错误", time: "12 分钟前" },
					{ tone: "ok", text: "证书到期提醒已处理", time: "1 小时前" },
				],
			},
			"react-design-warm": {
				theme: "warm",
				layout: "warm",
				brand: "小食光",
				nav: ["发现", "分类", "我的收藏", "本周榜单"],
				searchNoun: "菜谱、食材或难度",
				eyebrow: "今日推荐 · 冬日暖食",
				heroTitle: "今天，想吃点什么？",
				heroDesc: "收录 200+ 道步骤清晰的家常菜谱，按冰箱现有食材筛选，30 分钟也能做出一顿热乎饭。",
				cta: "看看冰箱里有什么",
				searchHint: "搜索菜谱",
				featured: { badge: "编辑精选", title: "番茄牛腩煲 · 一锅出的周末晚餐", desc: "牛腩炖到软烂，番茄的酸甜全部融进汤里，配一碗米饭刚好。", meta: "4.9 分 · 128 人做过" },
				chips: ["全部菜谱", "快手菜", "一锅出", "低脂轻食", "烘焙甜点", "冬日暖汤"],
				cards: [
					{ tone: "c1", label: "20 分钟 · 快手", title: "蒜香黄油虾仁意面", desc: "蒜香浓郁、简单不出错的工作日晚餐。", metaLeft: "4.8 分 · 236 人做过", metaRight: "难度 简单" },
					{ tone: "c2", label: "30 分钟 · 一锅出", title: "南瓜鸡肉焖饭", desc: "甜糯南瓜与嫩鸡腿肉，一锅搞定主食与菜。", metaLeft: "4.9 分 · 184 人做过", metaRight: "难度 简单" },
					{ tone: "c3", label: "15 分钟 · 低脂", title: "牛油果鸡胸能量碗", desc: "高蛋白低碳水，适合健身后的一餐。", metaLeft: "4.7 分 · 92 人做过", metaRight: "难度 简单" },
					{ tone: "c4", label: "40 分钟 · 暖汤", title: "玉米胡萝卜排骨汤", desc: "清甜温润，适合全家人一起喝。", metaLeft: "4.8 分 · 156 人做过", metaRight: "难度 中等" },
					{ tone: "c5", label: "35 分钟 · 烘焙", title: "巴斯克芝士蛋糕", desc: "外焦里嫩，零失败的高颜值下午茶。", metaLeft: "4.9 分 · 310 人做过", metaRight: "难度 中等" },
					{ tone: "c6", label: "10 分钟 · 早餐", title: "厚蛋烧三明治", desc: "柔软厚蛋配吐司，出门前也能吃好。", metaLeft: "4.6 分 · 71 人做过", metaRight: "难度 简单" },
				],
			},
			"react-design-ink": {
				theme: "ink",
				layout: "ink",
				kind: "todo",
				brand: "墨记",
				nav: ["今天", "收集箱", "计划", "笔记", "已完成"],
				title: "今天",
				count: "6 项待办 · 2 项已完成",
				tasks: [
					{ title: "整理本周阅读笔记，提炼三条行动项", tag: "阅读", time: "上午", note: "《卡片笔记写作法》", done: true },
					{ title: "回复设计评审的修改意见", tag: "工作", time: "10:30", note: "3 条评论待处理", done: true },
					{ title: "完成季度复盘初稿", tag: "写作", time: "14:00", note: "重点写用户增长与留存", done: false },
					{ title: "预约周末的牙医检查", tag: "生活", time: "下午", note: "", done: false },
					{ title: "梳理下月学习计划", tag: "计划", time: "晚上", note: "先列主题再排时间", done: false },
					{ title: "睡前阅读 30 分钟", tag: "习惯", time: "22:30", note: "", done: false },
				],
				note: "把注意力放在少数真正重要的事情上。今天先把季度复盘完成，再处理零散消息；每完成一项就划掉一项，不追求一开始就完美。",
			},
			"react-design-vibrant": {
				theme: "vibrant",
				layout: "vibrant",
				brand: "FlowBoard",
				nav: ["总览", "项目", "任务", "团队", "设置"],
				title: "协作空间",
				desc: "早上好，陈默 · 今天有 3 个任务需要你推进",
				cta: "新建项目",
				stats: [
					{ label: "进行中的项目", value: "8" },
					{ label: "本周完成任务", value: "42" },
					{ label: "团队成员", value: "16" },
				],
				panelTitle: "进行中的项目",
				projects: [
					{ name: "官网改版 · 12 月上线", state: "设计中", progress: 68, meta: "陈默 · 本周五评审" },
					{ name: "移动端体验优化", state: "开发中", progress: 46, meta: "林夏 · 12-24 提测" },
					{ name: "客户成功知识库", state: "规划中", progress: 24, meta: "周予 · 需求梳理" },
				],
				activityTitle: "团队动态",
				activities: [
					{ who: "林夏", what: "完成了「首页动效方案」设计稿", time: "12 分钟前", tone: "a2" },
					{ who: "周予", what: "在「移动端体验优化」中创建了 3 个任务", time: "1 小时前", tone: "a3" },
					{ who: "许言", what: "评论了「客户成功知识库」的信息架构", time: "2 小时前", tone: "a4" },
					{ who: "陈默", what: "将「官网改版」评审时间调整到周五 15:00", time: "今天 09:12", tone: "a1" },
				],
			},
			"react-domain-kanban": {
				theme: "vibrant",
				layout: "kanban",
				brand: "云启协作",
				nav: ["项目概览", "任务看板", "成员", "文档"],
				title: "云启计划 · 看板",
				desc: "冲刺 12 月版本发布 · 距目标还有 6 天",
				columns: [
					{
						name: "待办",
						cards: [
							{ tag: "需求", title: "梳理导出报表的字段清单", desc: "与运营确认 12 个导出字段及排序规则。", priority: "中", owner: "林夏", tone: "a2", meta: "12-20 截止" },
							{ tag: "设计", title: "补充空态与错误态插画", desc: "覆盖列表、详情与搜索无结果三种场景。", priority: "低", owner: "许言", tone: "a4", meta: "12-21 截止" },
						],
					},
					{
						name: "进行中",
						cards: [
							{ tag: "开发", title: "任务筛选栏与关键字搜索", desc: "支持按负责人、优先级与标签组合筛选。", priority: "高", owner: "陈默", tone: "a1", progress: 65, meta: "今天更新" },
							{ tag: "开发", title: "批量移动任务状态", desc: "支持多选后统一移动到目标列并记录日志。", priority: "中", owner: "周予", tone: "a3", progress: 35, meta: "明天更新" },
						],
					},
					{
						name: "已完成",
						cards: [
							{ tag: "基础", title: "看板列布局与响应式适配", desc: "桌面三列，窄屏横向滑动并保留快捷切换。", owner: "陈默", tone: "a1", meta: "已完成 · 12-15" },
							{ tag: "协作", title: "成员头像与负责人分配", desc: "支持在任务卡片上快速切换负责人。", owner: "林夏", tone: "a2", meta: "已完成 · 12-14" },
						],
					},
				],
			},
			"react-domain-crm": {
				theme: "ops",
				layout: "ops",
				logo: "禾",
				brand: "禾木 CRM",
				breadcrumb: "客户管理 / 全部客户",
				searchHint: "搜索客户、联系人或商机",
				navGroups: [
					{ label: "客户", items: [{ name: "销售概览" }, { name: "客户管理", active: true }, { name: "跟进记录" }] },
					{ label: "交易", items: [{ name: "商机管道" }, { name: "订单合同" }, { name: "回款管理" }] },
				],
				title: "客户管理",
				desc: "维护客户档案、跟进阶段与成交进展",
				primaryAction: "新建客户",
				kpis: [
					{ label: "客户总数", value: "1,286", delta: "+24 本月新增" },
					{ label: "跟进中客户", value: "64", delta: "+8 本周" },
					{ label: "本月成交额", value: "¥ 286,400", delta: "+14.2%" },
					{ label: "赢单率", value: "32.6%", delta: "+2.8%" },
				],
				filters: ["全部客户", "潜在客户", "跟进中", "已成交", "已流失"],
				columns: ["客户", "行业", "负责人", "阶段", "最近跟进"],
				total: 64,
				rows: [
					{ cells: opsRow([avatarCell("星河零售", "a1"), "零售连锁", avatarCell("周明", "a3"), tagCell("跟进中", "accent"), "今天 10:20"]) },
					{ cells: opsRow([avatarCell("云杉教育", "a2"), "在线教育", avatarCell("林夏", "a2"), tagCell("已成交", "success"), "昨天 16:40"]) },
					{ cells: opsRow([avatarCell("禾木家居", "a5"), "家居制造", avatarCell("陈默", "a1"), tagCell("潜在客户", "warning"), "昨天 11:05"]) },
					{ cells: opsRow([avatarCell("远山文旅", "a3"), "文旅服务", avatarCell("许言", "a4"), tagCell("跟进中", "accent"), "12-15"]) },
					{ cells: opsRow([avatarCell("青禾社区", "a4"), "社区服务", avatarCell("周明", "a3"), tagCell("已流失", "danger"), "12-12"]) },
				],
			},
			"react-domain-knowledge": {
				theme: "editorial",
				layout: "knowledge",
				brand: "知页 · 团队知识库",
				nav: ["文档库", "会议纪要", "待办", "团队"],
				cta: "写纪要",
				docs: [
					{ title: "12 月产品评审会议纪要", meta: "12-16 · 产品组 · 6 条待办", active: true },
					{ title: "Q4 用户访谈结论汇总", meta: "12-14 · 用户研究 · 4 条待办" },
					{ title: "官网改版范围与时间表", meta: "12-12 · 市场组 · 5 条待办" },
					{ title: "数据看板指标口径说明", meta: "12-10 · 数据组 · 3 条待办" },
					{ title: "新成员入职指引（2026 版）", meta: "12-08 · 行政组 · 2 条待办" },
				],
				reader: {
					kicker: "会议纪要 · 产品评审",
					title: "12 月产品评审会议纪要",
					author: "林夏",
					date: "2026-12-16",
					read: "阅读 5 分钟",
					paragraphs: [
						"本次评审围绕移动端体验优化、导出报表与空态设计三项议题展开。会议确认：移动端优先解决筛选与快捷状态切换，导出报表以运营字段清单为准，空态设计统一使用同一套插画与按钮层级。",
						"讨论指出，当前页面主要问题集中在信息层级与操作区位置：列表页筛选条件分散、详情页操作按钮不突出、窄屏下表格横向溢出。会后由设计与前端共同确认新版筛选栏方案。",
					],
					callout: "待办：陈默负责筛选栏开发（12-20 前）；林夏补充空态设计稿（12-19 前）；周予更新导出字段清单（12-18 前）。",
					tail: ["下次评审时间定于 12 月 23 日 15:00，重点检查移动端改版与导出功能验收结果。会前请各负责人更新进度与风险项。"],
				},
			},
			"react-domain-dashboard": {
				theme: "analytics",
				layout: "analytics",
				brand: "星图经营看板",
				nav: ["经营总览", "销售分析", "商品表现", "渠道来源", "报表"],
				title: "经营数据总览",
				desc: "本月累计表现与渠道变化趋势",
				ranges: ["本月", "本季度", "今年"],
				kpis: [
					{ label: "本月营收", value: "¥ 862,400", delta: "+16.8%", hint: "本月" },
					{ label: "订单量", value: "3,284", delta: "+11.2%", hint: "本月" },
					{ label: "客单价", value: "¥ 262.6", delta: "+5.1%", hint: "本月" },
					{ label: "复购率", value: "38.4%", delta: "+3.6%", hint: "本月" },
				],
				lineTitle: "营收趋势",
				lineHint: "按日汇总",
				barTitle: "渠道贡献",
				barHint: "小程序占比最高",
				bars: [
					{ label: "小程序", height: 84 },
					{ label: "H5", height: 62 },
					{ label: "线下", height: 46 },
					{ label: "社群", height: 38 },
					{ label: "第三方", height: 22 },
				],
				listTitle: "畅销商品 Top",
				rows: [
					{ name: "山野坚果礼盒", value: "¥ 128,400", meta: "326 单" },
					{ name: "冬日暖饮套装", value: "¥ 96,200", meta: "281 单" },
					{ name: "手工燕麦饼干", value: "¥ 72,600", meta: "418 单" },
					{ name: "原木香薰礼盒", value: "¥ 58,300", meta: "164 单" },
				],
				alertTitle: "异常与提醒",
				alerts: [
					{ tone: "warn", text: "「手工燕麦饼干」库存低于安全阈值", time: "10 分钟前" },
					{ tone: "warn", text: "H5 渠道转化率较上周下降 3.2%", time: "2 小时前" },
					{ tone: "ok", text: "本月营收目标已完成 86%", time: "今天 09:00" },
				],
			},
			"react-domain-shop": {
				theme: "warm",
				layout: "warm",
				brand: "山野杂货铺",
				nav: ["精选好物", "当季食材", "礼盒定制", "我的订单"],
				searchNoun: "商品或产地",
				eyebrow: "本季上新 · 山野风味",
				heroTitle: "把山野的好物，带回日常",
				heroDesc: "从产地直采的坚果、果干与手作酱料，每一样都经过挑选与试吃，适合自用也适合作为节日礼物。",
				cta: "逛逛当季好物",
				searchHint: "搜索商品",
				featured: { badge: "当季热卖", title: "山野坚果礼盒 · 冬日限定装", desc: "六种坚果搭配蜂蜜烘烤，独立小包装，送朋友体面又实用。", meta: "¥ 168 · 已售 326 件" },
				chips: ["全部商品", "坚果果干", "手作酱料", "谷物冲饮", "礼盒", "新品"],
				cards: [
					{ tone: "c1", label: "坚果", title: "蜂蜜烘烤混合坚果", desc: "低温慢烘，香脆不腻，250g 分享装。", metaLeft: "¥ 58", metaRight: "已售 420 件" },
					{ tone: "c2", label: "果干", title: "无添加冻干草莓脆", desc: "整颗冻干，保留果香与酥脆口感。", metaLeft: "¥ 36", metaRight: "已售 286 件" },
					{ tone: "c3", label: "谷物", title: "黑芝麻核桃粉", desc: "现磨细粉，热水一冲即饮的早餐搭档。", metaLeft: "¥ 45", metaRight: "已售 192 件" },
					{ tone: "c4", label: "酱料", title: "手作番茄罗勒酱", desc: "新鲜番茄慢熬，拌面、蘸面包都合适。", metaLeft: "¥ 32", metaRight: "已售 158 件" },
					{ tone: "c5", label: "礼盒", title: "四季茶点礼盒", desc: "四种茶点组合，附手写祝福卡。", metaLeft: "¥ 128", metaRight: "已售 96 件" },
					{ tone: "c6", label: "新品", title: "桂花乌龙冷泡包", desc: "冷泡更方便，清甜桂花香。", metaLeft: "¥ 39", metaRight: "已售 74 件" },
				],
			},
			"react-domain-booking": {
				theme: "ink",
				layout: "ink",
				kind: "booking",
				brand: "片刻 · 预约",
				nav: ["预约日历", "服务项目", "客户记录", "设置"],
				title: "今日预约",
				count: "12 月 17 日周四 · 6 个时段",
				slots: [
					{ time: "10:00", state: "可预约" },
					{ time: "11:00", state: "还剩 1 位" },
					{ time: "14:00", state: "已约满" },
					{ time: "15:30", state: "可预约" },
				],
				appointments: [
					{ title: "林夏 · 基础护理", time: "11:00 - 12:00", service: "基础护理", staff: "陈老师", state: "已确认", tone: "success", done: false },
					{ title: "周予 · 深度清洁", time: "14:00 - 15:00", service: "深度清洁", staff: "许老师", state: "进行中", tone: "accent", done: false },
					{ title: "陈默 · 复诊检查", time: "09:30 - 10:00", service: "复诊检查", staff: "陈老师", state: "已完成", tone: "success", done: true },
				],
				note: "今日 14:00 时段已约满；请提前 10 分钟提醒顾客到店。取消或改期请及时在日程中释放时段，方便其他顾客预约。",
			},
			"react-shadcn-admin": {
				theme: "shadcn",
				layout: "ops",
				logo: "墨",
				brand: "墨线工单",
				breadcrumb: "工作台 / 工单管理",
				searchHint: "搜索工单、客户或负责人",
				navGroups: [
					{ label: "服务", items: [{ name: "概览" }, { name: "工单管理", active: true }, { name: "客户档案" }, { name: "知识库" }] },
					{ label: "系统", items: [{ name: "成员与权限" }, { name: "操作日志" }] },
				],
				title: "工单中心",
				desc: "集中处理客户工单、优先级与响应进度",
				primaryAction: "新建工单",
				kpis: [
					{ label: "待处理工单", value: "128", delta: "-12 较昨日" },
					{ label: "今日新增", value: "36", delta: "+8.6%" },
					{ label: "平均响应时长", value: "8m 24s", delta: "-1m 10s" },
					{ label: "客户满意度", value: "96.4%", delta: "+1.2%" },
				],
				filters: ["全部", "待分配", "处理中", "待客户确认", "已挂起"],
				columns: ["工单", "客户", "负责人", "状态", "更新时间"],
				total: 128,
				rows: [
					{ cells: opsRow(["#TK-4821 导出报表数据缺少字段", avatarCell("星河零售", "a1"), avatarCell("周明", "a3"), tagCell("处理中", "accent"), "3 分钟前"]) },
					{ cells: opsRow(["#TK-4817 无法接收短信验证码", avatarCell("云杉教育", "a2"), avatarCell("许言", "a4"), tagCell("待分配", "warning"), "12 分钟前"]) },
					{ cells: opsRow(["#TK-4809 历史订单状态显示异常", avatarCell("禾木家居", "a5"), avatarCell("林夏", "a2"), tagCell("待客户确认", "success"), "26 分钟前"]) },
					{ cells: opsRow(["#TK-4802 批量导入进度卡在 80%", avatarCell("远山文旅", "a1"), avatarCell("陈默", "a1"), tagCell("处理中", "accent"), "1 小时前"]) },
					{ cells: opsRow(["#TK-4795 账号权限申请未生效", avatarCell("青禾社区", "a4"), avatarCell("周明", "a3"), tagCell("已挂起", "danger"), "2 小时前"]) },
				],
			},
			"react-shadcn-dashboard": {
				theme: "shadcn",
				layout: "analytics",
				brand: "方寸数据",
				nav: ["经营总览", "订单分析", "客户留存", "渠道来源", "报表"],
				title: "经营数据总览",
				desc: "本月累计表现与渠道变化趋势",
				ranges: ["本月", "本季度", "今年"],
				kpis: [
					{ label: "本月营收", value: "¥ 862,400", delta: "+16.8%", hint: "本月" },
					{ label: "订单量", value: "3,284", delta: "+11.2%", hint: "本月" },
					{ label: "客单价", value: "¥ 262.6", delta: "+5.1%", hint: "本月" },
					{ label: "复购率", value: "38.4%", delta: "+3.6%", hint: "本月" },
				],
				lineTitle: "营收趋势",
				lineHint: "按日汇总",
				barTitle: "渠道贡献",
				barHint: "小程序占比最高",
				bars: [
					{ label: "小程序", height: 84 },
					{ label: "H5", height: 62 },
					{ label: "线下", height: 46 },
					{ label: "社群", height: 38 },
					{ label: "第三方", height: 22 },
				],
				listTitle: "畅销商品 Top",
				rows: [
					{ name: "山野坚果礼盒", value: "¥ 128,400", meta: "326 单" },
					{ name: "冬日暖饮套装", value: "¥ 96,200", meta: "281 单" },
					{ name: "手工燕麦饼干", value: "¥ 72,600", meta: "418 单" },
					{ name: "原木香薰礼盒", value: "¥ 58,300", meta: "164 单" },
				],
				alertTitle: "异常与提醒",
				alerts: [
					{ tone: "warn", text: "「手工燕麦饼干」库存低于安全阈值", time: "10 分钟前" },
					{ tone: "warn", text: "H5 渠道转化率较上周下降 3.2%", time: "2 小时前" },
					{ tone: "ok", text: "本月营收目标已完成 86%", time: "今天 09:00" },
				],
			},
			"react-shadcn-flow": {
				theme: "shadcn",
				layout: "ink",
				brand: "墨线审批",
				nav: ["待我审批", "已处理", "抄送我", "归档"],
				title: "待我审批",
				count: "6 条待处理 · 2 条今日到期",
				tasks: [
					{ title: "Q4 渠道合作合同审批", tag: "合同", time: "今天 16:00", note: "金额 ¥ 86,000 · 法务已确认", done: false },
					{ title: "新供应商入驻资质审核", tag: "资质", time: "今天 14:30", note: "营业执照与质检报告已上传", done: false },
					{ title: "市场活动预算追加申请", tag: "预算", time: "今天 11:00", note: "追加 ¥ 12,000 · 需财务复核", done: false },
					{ title: "官网改版需求评审", tag: "需求", time: "昨天 17:20", note: "已由产品负责人确认范围", done: true },
					{ title: "办公用品采购单确认", tag: "采购", time: "昨天 10:05", note: "已归档 · 张敏提交", done: true },
				],
				note: "审批流程：所有申请会在提交后 24 小时内完成首次响应；驳回时请填写具体原因，方便申请人补充资料后重新提交。",
			},
			"react-heroui-workspace": {
				theme: "heroui",
				layout: "ops",
				logo: "F",
				brand: "Flowly 工作台",
				breadcrumb: "工作台 / 项目协作",
				searchHint: "搜索项目、任务或成员",
				navGroups: [
					{ label: "协作", items: [{ name: "工作台", active: true }, { name: "项目", }, { name: "任务" }, { name: "文档" }] },
					{ label: "团队", items: [{ name: "成员" }, { name: "设置" }] },
				],
				title: "协作空间",
				desc: "早上好，陈默。今天有 3 个任务需要你推进",
				primaryAction: "新建项目",
				kpis: [
					{ label: "进行中的项目", value: "8", delta: "+2 本月" },
					{ label: "本周完成任务", value: "42", delta: "+14 本周" },
					{ label: "团队成员", value: "16", delta: "+2 本周" },
					{ label: "准时完成率", value: "92%", delta: "+4.2%" },
				],
				filters: ["全部项目", "进行中", "规划中", "已完成", "我负责的"],
				columns: ["项目", "负责人", "状态", "进度", "更新时间"],
				total: 16,
				rows: [
					{ cells: opsRow(["官网改版 · 12 月上线", avatarCell("陈默", "a1"), tagCell("设计中", "accent"), "68%", "今天 10:20"]) },
					{ cells: opsRow(["移动端体验优化", avatarCell("林夏", "a2"), tagCell("开发中", "accent"), "46%", "今天 09:40"]) },
					{ cells: opsRow(["客户成功知识库", avatarCell("周予", "a3"), tagCell("规划中", "warning"), "24%", "昨天 17:15"]) },
					{ cells: opsRow(["年度复盘与规划", avatarCell("许言", "a4"), tagCell("已完成", "success"), "100%", "12-15"]) },
					{ cells: opsRow(["帮助中心改版", avatarCell("宋川", "a5"), tagCell("进行中", "accent"), "58%", "12-14"]) },
				],
			},
			"react-heroui-shop": {
				theme: "heroui",
				layout: "warm",
				brand: "山野杂货铺",
				nav: ["精选好物", "当季食材", "礼盒定制", "我的订单"],
				searchNoun: "商品或产地",
				eyebrow: "本季上新 · 山野风味",
				heroTitle: "把山野的好物，带回日常",
				heroDesc: "从产地直采的坚果、果干与手作酱料，每一样都经过挑选与试吃，适合自用也适合作为节日礼物。",
				cta: "逛逛当季好物",
				searchHint: "搜索商品",
				featured: { badge: "当季热卖", title: "山野坚果礼盒 · 冬日限定装", desc: "六种坚果搭配蜂蜜烘烤，独立小包装，送朋友体面又实用。", meta: "¥ 168 · 已售 326 件" },
				chips: ["全部商品", "坚果果干", "手作酱料", "谷物冲饮", "礼盒", "新品"],
				cards: [
					{ tone: "c1", label: "坚果", title: "蜂蜜烘烤混合坚果", desc: "低温慢烘，香脆不腻，250g 分享装。", metaLeft: "¥ 58", metaRight: "已售 420 件" },
					{ tone: "c2", label: "果干", title: "无添加冻干草莓脆", desc: "整颗冻干，保留果香与酥脆口感。", metaLeft: "¥ 36", metaRight: "已售 286 件" },
					{ tone: "c3", label: "谷物", title: "黑芝麻核桃粉", desc: "现磨细粉，热水一冲即饮的早餐搭档。", metaLeft: "¥ 45", metaRight: "已售 192 件" },
					{ tone: "c4", label: "酱料", title: "手作番茄罗勒酱", desc: "新鲜番茄慢熬，拌面、蘸面包都合适。", metaLeft: "¥ 32", metaRight: "已售 158 件" },
					{ tone: "c5", label: "礼盒", title: "四季茶点礼盒", desc: "四种茶点组合，附手写祝福卡。", metaLeft: "¥ 128", metaRight: "已售 96 件" },
					{ tone: "c6", label: "新品", title: "桂花乌龙冷泡包", desc: "冷泡更方便，清甜桂花香。", metaLeft: "¥ 39", metaRight: "已售 74 件" },
				],
			},
			"react-heroui-booking": {
				theme: "heroui",
				layout: "ink",
				kind: "booking",
				brand: "片刻 · 预约",
				nav: ["预约日历", "服务项目", "客户记录", "设置"],
				title: "今日预约",
				count: "12 月 17 日周四 · 6 个时段",
				slots: [
					{ time: "10:00", state: "可预约" },
					{ time: "11:00", state: "还剩 1 位" },
					{ time: "14:00", state: "已约满" },
					{ time: "15:30", state: "可预约" },
				],
				appointments: [
					{ title: "林夏 · 基础护理", time: "11:00 - 12:00", service: "基础护理", staff: "陈老师", state: "已确认", tone: "success", done: false },
					{ title: "周予 · 深度清洁", time: "14:00 - 15:00", service: "深度清洁", staff: "许老师", state: "进行中", tone: "accent", done: false },
					{ title: "陈默 · 复诊检查", time: "09:30 - 10:00", service: "复诊检查", staff: "陈老师", state: "已完成", tone: "success", done: true },
				],
				note: "今日 14:00 时段已约满；请提前 10 分钟提醒顾客到店。取消或改期请及时在日程中释放时段，方便其他顾客预约。",
			},
		};
	}
})();
