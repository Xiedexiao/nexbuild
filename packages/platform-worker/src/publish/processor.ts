// Publish pipeline (ws3 spec §4 + taskbook §2): freeze source → build frontend (and backend when
// the full-stack template is used) → artifact copy → manifest (static | node) → settle as
// pending_review. 激活与部署交接由管理员审核完成（api: POST /admin/releases/:id/review）：
//   docker  (default): api 走 bridgeReleaseOnline → deployer 建镜像并 owning 容器。
//   process (fallback): api 入队 nb:publish 控制任务，由本 worker 拉起 node 运行时。
// Failure never touches the currently active release; build_log keeps the last 8KB.
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type EventPayloadMap,
	type PlatformEventType,
	type PublishJob,
	RELEASE_SERVER_SUBDIR,
	truncateSummary,
} from "@nexbuild/platform-shared";
import { codeSnapshots, projects, releases } from "@nexbuild/platform-shared/schema";
import { and, eq } from "drizzle-orm";
import type { Redis } from "ioredis";
import { type BackendLayout, detectBackend } from "../backend/detect.ts";
import { deriveCompiledStartCommand } from "../backend/layout.ts";
import { waitForPendingFinalizer } from "../engine/snapshot-finalizer.ts";
import { extractSnapshotLocal, fetchCodeSnapshotLocal, restoreWorkspace } from "../generation/workspace-sync.ts";
import type { Db } from "../lib/db.ts";
import { sanitizeEnv, type WorkerEnv } from "../lib/env.ts";
import { type EventSink, findLatestConversationId } from "../lib/events.ts";
import type { Logger } from "../lib/log.ts";
import { runCommand } from "../lib/proc.ts";
import {
	BACKEND_ARTIFACT_EXCLUDES,
	copyTreeFiltered,
	copyTreeHardlinked,
	createSourceTarGz,
	ensureDir,
	existsPath,
	listDir,
	sha256File,
	workspacePath,
} from "../lib/workspace.ts";
import { uploadReleaseArtifact } from "./artifact-store.ts";
import {
	type BuildLayoutFacts,
	buildNodeReleaseManifest,
	buildReleaseManifest,
	hasBuildScript,
	pickArtifactDirName,
	releaseArtifactDir,
	releaseBasePath,
	releaseManifestPath,
	releaseServerDir,
	releaseStaticDir,
	renderReleaseManifest,
	resolveBuildDirName,
	tailText,
} from "./layout.ts";

/**
 * Runtime lifecycle hooks the publish pipeline needs (implemented by runtime/processor.ts).
 * `control` covers the "job for an already settled release" path: the frozen PublishJob payload
 * ({releaseId, projectId}) doubles as the runtime control request, so the api can trigger
 * restart/offline/self-heal on the existing queue without a new contract.
 */
export interface ReleaseRuntimeControl {
	control(releaseId: string): Promise<boolean>;
	start(releaseId: string, reason: string): Promise<void>;
	stop(releaseId: string, reason: string): Promise<void>;
}

export interface PublishDeps {
	env: WorkerEnv;
	db: Db;
	redis: Redis;
	events: EventSink;
	log: Logger;
	runtime: ReleaseRuntimeControl;
}

const NPM_INSTALL_TIMEOUT_MS = 15 * 60_000;
const NPM_BUILD_TIMEOUT_MS = 20 * 60_000;

/**
 * Env for the publish installs: the sanitized worker env plus NPM_CONFIG_REGISTRY resolved from the
 * platform-wide NB_NPM_REGISTRY (the same knob engine/scaffold.ts writes into generated workspaces'
 * .npmrc; npmmirror by default). Env form because npm reads a per-project .npmrc only at the local
 * prefix (the first ancestor holding package.json/node_modules — npm 11 @npmcli/config), so the
 * artifact server/ dir install would otherwise resolve against the default registry.npmjs.org; one
 * definition here covers all three install sites without touching install semantics elsewhere.
 */
function publishNpmEnv(): Record<string, string> {
	return {
		...sanitizeEnv(process.env),
		NPM_CONFIG_REGISTRY: process.env.NB_NPM_REGISTRY?.trim() || "https://registry.npmmirror.com",
	};
}

class ReleaseFailure extends Error {}

export async function handlePublishJob(deps: PublishDeps, job: PublishJob): Promise<void> {
	const releaseId = job.releaseId;
	if (typeof releaseId !== "string" || releaseId === "") {
		deps.log.warn("malformed publish job payload; dropping", { job });
		return;
	}
	const releaseRows = await deps.db.select().from(releases).where(eq(releases.id, releaseId)).limit(1);
	const release = releaseRows[0];
	if (release === undefined) {
		deps.log.warn("release row missing; dropping publish job", { releaseId });
		return;
	}
	if (release.state !== "building") {
		// A job for an already-settled release is a runtime control request (restart / offline /
		// self-heal); see ReleaseRuntimeControl.
		deps.log.info("release not in building state; treating as runtime control", {
			releaseId,
			state: release.state,
		});
		await deps.runtime.control(releaseId);
		return;
	}
	// the frozen wire payload may be minimal ({releaseId}); backfill projectId from the release row
	const projectId = typeof job.projectId === "string" && job.projectId !== "" ? job.projectId : release.projectId;
	const projectRows = await deps.db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
	const project = projectRows[0];
	if (project === undefined) {
		await failRelease(deps, releaseId, release.version, null, "项目不存在", undefined);
		return;
	}
	// release.* events go to the project's latest conversation (ws3 spec §4)
	const conversationId = await findLatestConversationId(deps.db, projectId);

	// C1 race guard: a terminal turn registers a background finalizer (versioned tar chain)
	// synchronously before releasing the workspace lock. Wait before the first read of the
	// live workspace below — and, clustered, before fetchCodeSnapshotLocal pulls a freshly
	// packed version — so a build never consumes a torn tree or a not-yet-uploaded tar.
	// Applied unconditionally: the wait is free when no finalizer is registered, and snapshot
	// builds benefit from the same guarantee on their relay object.
	await waitForPendingFinalizer(projectId);

	const emit = async <T extends PlatformEventType>(type: T, payload: EventPayloadMap[T]): Promise<void> => {
		if (conversationId === null) return;
		await deps.events.appendEvent({ conversationId, type, payload });
	};

	const artifactDir = releaseArtifactDir(deps.env.releasesDir, projectId, release.releaseSeq);
	const staticDir = releaseStaticDir(artifactDir);
	// 构建源：默认实时工作区；发布历史版本时从来源快照解包到独立目录（按 release 缓存）。
	let ws = workspacePath(deps.env.workspacesDir, projectId);
	if (release.sourceSnapshotId !== null) {
		const [snap] = await deps.db
			.select()
			.from(codeSnapshots)
			.where(eq(codeSnapshots.id, release.sourceSnapshotId))
			.limit(1);
		if (snap === undefined) {
			await failRelease(deps, releaseId, release.version, null, "代码快照不存在", undefined);
			return;
		}
		ws = join(deps.env.snapshotsDir, ".build", release.id);
		if ((await listDir(ws)).length === 0) {
			// Cluster: the snapshot tar may have been packed on another node; pull it before
			// extracting (a missing local file with the store disabled surfaces as the same
			// readable failure extractSnapshotLocal's tar error would give).
			const tarFile = join(deps.env.snapshotsDir, snap.storageKey);
			if (!(await existsPath(tarFile))) {
				await fetchCodeSnapshotLocal({
					store: deps.env.objectStore,
					config: deps.env.objectStoreConfig,
					snapshotsDir: deps.env.snapshotsDir,
					storageKey: snap.storageKey,
					log: deps.log,
				});
			}
			await extractSnapshotLocal(deps.env.snapshotsDir, snap.storageKey, ws);
		}
	} else if ((await listDir(ws)).length === 0) {
		// Cluster: a rescheduled publish of the LIVE workspace may land on a node that never ran
		// the project's turns; pull the relocated tree before declaring the workspace missing.
		await restoreWorkspace({
			store: deps.env.objectStore,
			config: deps.env.objectStoreConfig,
			workspaceDir: ws,
			projectId,
			log: deps.log,
		});
	}
	let buildLog = "";

	try {
		await emit("release.started", { releaseId, version: release.version });
		if (!(await existsPath(ws)) || (await listDir(ws)).length === 0) {
			throw new ReleaseFailure("工作区不存在，无法发布");
		}
		await rm(artifactDir, { recursive: true, force: true });
		await ensureDir(staticDir);

		// 1) freeze source (tar.gz minus generated dirs) → sha256 digest
		await emit("release.progress", { releaseId, step: "freeze", message: "冻结源码快照…" });
		const tarPath = join(artifactDir, "source.tar.gz");
		const tar = await createSourceTarGz(ws, tarPath);
		if (tar.code !== 0) {
			throw new ReleaseFailure(`源码冻结失败（tar code=${tar.code}）：${truncateSummary(tar.stderr, 400)}`);
		}
		const sourceDigest = await sha256File(tarPath);
		await deps.db.update(releases).set({ sourceDigest }).where(eq(releases.id, releaseId));

		// 2) build frontend + backend (taskbook §2: full-stack templates build both separately)
		await emit("release.progress", { releaseId, step: "build", message: "构建发布产物…" });
		const facts: BuildLayoutFacts = {
			frontendPackageJson: await existsPath(join(ws, "frontend", "package.json")),
			rootPackageJson: await existsPath(join(ws, "package.json")),
			rootIndexHtml: await existsPath(join(ws, "index.html")),
			frontendIndexHtml: await existsPath(join(ws, "frontend", "index.html")),
		};
		const backend = await detectBackend(ws);
		const buildDirName = resolveBuildDirName(facts);
		if (buildDirName === null && backend === null) {
			throw new ReleaseFailure("工作区中没有可发布的内容（缺少 package.json 或 index.html）");
		}
		if (buildDirName !== null) {
			buildLog += await buildFrontend(emit, {
				releaseId,
				buildDir: join(ws, buildDirName),
				staticDir,
			});
		} else {
			buildLog += "(no frontend found; node artifact only)\n";
		}

		let serverDir: string | null = null;
		if (backend !== null) {
			serverDir = releaseServerDir(artifactDir);
			buildLog += await buildBackend(emit, {
				releaseId,
				backend,
				serverDir,
				releasesDir: deps.env.releasesDir,
				projectId,
				releaseSeq: release.releaseSeq,
				log: deps.log,
			});
		}

		const kind: "static" | "node" = serverDir === null ? "static" : "node";
		if (kind === "static" && !(await existsPath(join(staticDir, "index.html")))) {
			throw new ReleaseFailure("发布产物缺少 index.html");
		}

		// 3) manifest (frozen shapes: taskbook §2)
		const manifest =
			kind === "node"
				? buildNodeReleaseManifest({
						sourceDigest,
						createdAt: new Date(),
						// A compiled backend (buildScript present, e.g. the TS skeleton's `tsc`) runs from
						// its build output: the workspace start script references tsx, a devDependency that
						// never ships in the artifact (40-fullstack-template §3.4). buildNodeReleaseManifest
						// derives entry from this command, so both fields converge on dist/.
						startCommand:
							backend !== null && backend.packageJson?.buildScript != null
								? deriveCompiledStartCommand(backend.startScript)
								: (backend?.startScript ?? "node server.js"),
					})
				: buildReleaseManifest({ sourceDigest, createdAt: new Date() });
		await writeFile(releaseManifestPath(artifactDir), renderReleaseManifest(manifest), "utf8");

		// 3.5) mirror the artifact to object storage so a deployer on ANOTHER node can build the image.
		// No-op unless NB_OBJECT_STORE_* is configured; a single host keeps reading RELEASES_DIR.
		const upload = await uploadReleaseArtifact({
			store: deps.env.objectStore,
			config: deps.env.objectStoreConfig,
			artifactDir,
			projectId,
			releaseSeq: release.releaseSeq,
		});
		if (upload.uploaded) {
			deps.log.info("release artifact uploaded to object storage", {
				releaseId,
				key: upload.key,
				bytes: upload.bytes,
			});
			await emit("release.progress", {
				releaseId,
				step: "build",
				message: `制品已上传对象存储（${Math.round(upload.bytes / 1024)} KB）`,
			});
		}

		// 4) settle as pending_review: 构建产物就绪，激活/部署/上架由管理员审核（api review 路由）完成。
		await emit("release.progress", { releaseId, step: "review", message: "构建完成，等待管理员审核…" });
		await deps.db
			.update(releases)
			.set({
				state: "pending_review",
				artifactPath: artifactDir,
				artifactKind: kind,
				buildLog: tailText(buildLog) || null,
				updatedAt: new Date(),
			})
			.where(and(eq(releases.id, releaseId), eq(releases.state, "building")));
		deps.log.info("release awaiting review", {
			releaseId,
			version: release.version,
			artifactDir,
			kind,
			runtimeMode: deps.env.runtimeMode,
		});
		// The .build/<releaseId> extraction cache is now redundant (the source is frozen into
		// artifactDir/source.tar.gz); dropping it keeps snapshotsDir from growing per release.
		if (release.sourceSnapshotId !== null) {
			await rm(ws, { recursive: true, force: true }).catch(() => {});
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		// A failed snapshot build leaves a .build/<releaseId> cache nothing will ever reuse.
		if (release.sourceSnapshotId !== null) {
			await rm(ws, { recursive: true, force: true }).catch(() => {});
		}
		await failRelease(deps, releaseId, release.version, conversationId, message, buildLog);
	}
}

type Emit = <T extends PlatformEventType>(type: T, payload: EventPayloadMap[T]) => Promise<void>;

interface FrontendBuildInput {
	releaseId: string;
	buildDir: string;
	staticDir: string;
}

/**
 * Legacy-workspace migration: workspaces generated before the relative release base (VITE_BASE="./")
 * derive the router basename from import.meta.env.BASE_URL in src/main.tsx. Under the relative base
 * that evaluates to "." — react-router's stripBasename fails and the whole route tree renders null
 * (app mounts, zero errors, zero failed requests, blank page). Swap to HashRouter exactly like the
 * current skeleton so any pre-migration workspace heals itself on its next publish. Guarded on the
 * exact legacy pattern: a hand-written BrowserRouter with its own basename may be intentional.
 */
export async function migrateLegacyRouterBasename(buildDir: string): Promise<string> {
	const mainPath = join(buildDir, "src", "main.tsx");
	if (!(await existsPath(mainPath))) return "";
	const source = await readFile(mainPath, "utf8");
	if (!source.includes("<BrowserRouter basename={basename}>")) return "";
	// Only the template-derived basename (from BASE_URL) is known-broken under the relative base.
	if (!source.includes("import.meta.env.BASE_URL")) return "";
	const migrated = source
		.replaceAll('import { BrowserRouter } from "react-router-dom";', 'import { HashRouter } from "react-router-dom";')
		.replaceAll("<BrowserRouter basename={basename}>", "<HashRouter>")
		.replaceAll("</BrowserRouter>", "</HashRouter>");
	await writeFile(mainPath, migrated);
	return "(migrated legacy BrowserRouter basename to HashRouter for relative-base releases)\n";
}

/**
 * Legacy-workspace migration: pre-HashRouter generated apps redirect to the login page by joining
 * the relative BASE_URL with a PATH segment ("./login"), which escapes the hash router, hard-navigates
 * to /apps/{slug}/login and leaves the app half-signed-out after any 401. Rewrite to a hash change
 * ("#/login"), which is correct under HashRouter in any mount prefix. Guarded on the exact legacy
 * lines so hand-written interceptors are untouched; no-op when the file is absent.
 */
export async function migrateLegacyAuthRedirect(buildDir: string): Promise<string> {
	const clientPath = join(buildDir, "src", "api", "client.ts");
	if (!(await existsPath(clientPath))) return "";
	const source = await readFile(clientPath, "utf8");
	// "${base}login" 拆开拼接：避免 biome noTemplateCurlyInString 把字面量当模板占位符
	const legacyTarget = 'const target = base === "/" ? "/login" : `$' + "$" + "{base}login`;";
	if (!source.includes(legacyTarget)) return "";
	if (!source.includes("window.location.replace(target)")) return "";
	const migrated = source
		.replaceAll(legacyTarget, 'const target = "#/login";')
		.replaceAll(
			'if (!window.location.pathname.endsWith("/login")) window.location.replace(target);',
			'if (!window.location.hash.startsWith("#/login")) window.location.hash = target;',
		);
	await writeFile(clientPath, migrated);
	return "(migrated legacy 401 login redirect from path to hash routing)\n";
}

/** Build (vite) or copy the frontend into the artifact static dir; returns build-log lines. */
async function buildFrontend(emit: Emit, input: FrontendBuildInput): Promise<string> {
	const { buildDir, staticDir } = input;
	let buildLog = "";
	const packageJsonPath = join(buildDir, "package.json");
	if (await existsPath(packageJsonPath)) {
		if (!(await existsPath(join(buildDir, "node_modules")))) {
			await emit("release.progress", {
				releaseId: input.releaseId,
				step: "install",
				message: "安装前端依赖（npm install）…",
			});
			const install = await runCommand("npm", ["install", "--include=dev", "--no-audit", "--no-fund"], {
				cwd: buildDir,
				env: publishNpmEnv(),
				timeoutMs: NPM_INSTALL_TIMEOUT_MS,
			});
			buildLog += `$ npm install\n${install.stdout}\n${install.stderr}\n`;
			if (install.timedOut) throw new ReleaseFailure("npm install 超时（15 分钟）");
			if (install.code !== 0) throw new ReleaseFailure(`npm install 失败（code=${install.code}）`);
		}
		const packageJsonText = await readFile(packageJsonPath, "utf8");
		if (hasBuildScript(packageJsonText)) {
			buildLog += await migrateLegacyRouterBasename(buildDir);
			buildLog += await migrateLegacyAuthRedirect(buildDir);
			const viteBase = releaseBasePath();
			await emit("release.progress", {
				releaseId: input.releaseId,
				step: "build",
				message: `npm run build（VITE_BASE=${viteBase}）…`,
			});
			const build = await runCommand("npm", ["run", "build"], {
				cwd: buildDir,
				env: { ...sanitizeEnv(process.env), VITE_BASE: viteBase },
				timeoutMs: NPM_BUILD_TIMEOUT_MS,
			});
			buildLog += `$ npm run build\n${build.stdout}\n${build.stderr}\n`;
			if (build.timedOut) throw new ReleaseFailure("npm run build 超时（20 分钟）");
			if (build.code !== 0) throw new ReleaseFailure(`npm run build 失败（code=${build.code}）`);
			const artifactName = pickArtifactDirName(await listDir(buildDir));
			if (artifactName === null) throw new ReleaseFailure("构建完成但未找到 dist/ 或 build/ 产物目录");
			await copyTreeFiltered(join(buildDir, artifactName), staticDir);
			return buildLog;
		}
		if (await existsPath(join(buildDir, "index.html"))) {
			buildLog += "(no build script; copying static sources)\n";
			await copyTreeFiltered(buildDir, staticDir);
			return buildLog;
		}
		throw new ReleaseFailure("package.json 没有 build 脚本，且目录中没有 index.html");
	}
	if (await existsPath(join(buildDir, "index.html"))) {
		buildLog += "(static workspace; copying sources)\n";
		await copyTreeFiltered(buildDir, staticDir);
		return buildLog;
	}
	throw new ReleaseFailure("工作区中没有可发布的内容（缺少 package.json 或 index.html）");
}

interface BackendBuildInput {
	releaseId: string;
	backend: BackendLayout;
	serverDir: string;
	/** releases volume root; older artifacts of the same project live at {releasesDir}/{projectId}/{seq} */
	releasesDir: string;
	projectId: string;
	releaseSeq: number;
	log: Logger;
}

/**
 * Latest on-disk artifact of the same project with a lower releaseSeq whose server/node_modules is
 * still materialized (an npm install result we may hardlink-copy instead of reinstalling). Old
 * artifacts are intentionally kept on disk (only a same-releaseSeq rebuild clears one), which is
 * what makes this reuse possible. Returns the old artifact's server dir, or null.
 */
async function findPriorServerDir(releasesDir: string, projectId: string, releaseSeq: number): Promise<string | null> {
	const seqs: number[] = [];
	for (const name of await listDir(join(releasesDir, projectId))) {
		if (!/^\d+$/.test(name)) continue;
		const seq = Number(name);
		if (seq < releaseSeq) seqs.push(seq);
	}
	for (const seq of seqs.sort((a, b) => b - a)) {
		const serverDir = releaseServerDir(releaseArtifactDir(releasesDir, projectId, seq));
		if (await existsPath(join(serverDir, "node_modules"))) return serverDir;
	}
	return null;
}

/**
 * Two server dirs may share a node_modules tree when package.json is byte-identical and
 * package-lock.json agrees too (identical on both sides, or missing on both). A lockfile on only
 * one side means npm would resolve differently, so that combination never reuses.
 */
async function serverManifestsMatch(oldServerDir: string, newServerDir: string): Promise<boolean> {
	for (const name of ["package.json", "package-lock.json"]) {
		const oldPath = join(oldServerDir, name);
		const newPath = join(newServerDir, name);
		const [oldExists, newExists] = [await existsPath(oldPath), await existsPath(newPath)];
		if (oldExists !== newExists) return false;
		if (oldExists && (await sha256File(oldPath)) !== (await sha256File(newPath))) return false;
	}
	return true;
}

/**
 * Backend artifact (taskbook §2): optional `npm run build` in the workspace backend (so compiled
 * backends keep their dist/ output), copy the sources into the artifact's server dir, then install
 * runtime dependencies with `npm install --omit=dev` when package.json declares any — skipped when
 * the newest kept artifact has byte-identical manifests, whose node_modules is hardlink-copied.
 */
async function buildBackend(emit: Emit, input: BackendBuildInput): Promise<string> {
	const { releaseId, backend, serverDir } = input;
	let buildLog = `$ backend: ${backend.startScript}\n`;
	await emit("release.progress", { releaseId, step: "build-backend", message: "构建后端产物…" });
	if (backend.packageJson !== null && backend.packageJson.buildScript !== null) {
		if (!(await existsPath(join(backend.dir, "node_modules")))) {
			await emit("release.progress", { releaseId, step: "install-backend", message: "安装后端构建依赖…" });
			const install = await runCommand("npm", ["install", "--include=dev", "--no-audit", "--no-fund"], {
				cwd: backend.dir,
				env: publishNpmEnv(),
				timeoutMs: NPM_INSTALL_TIMEOUT_MS,
			});
			buildLog += `$ npm install (backend)\n${install.stdout}\n${install.stderr}\n`;
			if (install.timedOut) throw new ReleaseFailure("后端 npm install 超时（15 分钟）");
			if (install.code !== 0) throw new ReleaseFailure(`后端 npm install 失败（code=${install.code}）`);
		}
		await emit("release.progress", { releaseId, step: "build-backend", message: "npm run build（后端）…" });
		const build = await runCommand("npm", ["run", "build"], {
			cwd: backend.dir,
			env: sanitizeEnv(process.env),
			timeoutMs: NPM_BUILD_TIMEOUT_MS,
		});
		buildLog += `$ npm run build (backend)\n${build.stdout}\n${build.stderr}\n`;
		if (build.timedOut) throw new ReleaseFailure("后端 npm run build 超时（20 分钟）");
		if (build.code !== 0) throw new ReleaseFailure(`后端 npm run build 失败（code=${build.code}）`);
	}
	await copyTreeFiltered(backend.dir, serverDir, BACKEND_ARTIFACT_EXCLUDES);
	const dependencies = backend.packageJson?.dependencyCount ?? 0;
	if (dependencies > 0) {
		// Reuse path: when the manifests are byte-identical to the newest kept artifact, hardlink-copy
		// its node_modules instead of reinstalling (minutes of registry work becomes seconds).
		const priorServerDir = await findPriorServerDir(input.releasesDir, input.projectId, input.releaseSeq);
		if (priorServerDir !== null && (await serverManifestsMatch(priorServerDir, serverDir))) {
			const copied = await copyTreeHardlinked(join(priorServerDir, "node_modules"), join(serverDir, "node_modules"));
			if (copied !== null) {
				input.log.info("reused backend node_modules from previous release", {
					releaseId,
					projectId: input.projectId,
					releaseSeq: input.releaseSeq,
					mode: copied,
				});
				await emit("release.progress", {
					releaseId,
					step: "install-backend",
					message: `依赖未变更，复用上一版本 node_modules（${copied === "hardlink" ? "硬链接拷贝" : "完整拷贝"}）`,
				});
				buildLog += `$ reuse node_modules from previous release (${copied})\n`;
				return buildLog;
			}
			input.log.warn("hardlink copy of previous node_modules failed; falling back to npm install", {
				releaseId,
				projectId: input.projectId,
				releaseSeq: input.releaseSeq,
			});
		} else {
			input.log.info("no reusable prior node_modules; installing backend runtime deps", {
				releaseId,
				projectId: input.projectId,
				releaseSeq: input.releaseSeq,
			});
		}
		await emit("release.progress", {
			releaseId,
			step: "install-backend",
			message: `安装后端运行依赖（npm install --omit=dev，${dependencies} 个）…`,
		});
		const install = await runCommand("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"], {
			cwd: serverDir,
			env: publishNpmEnv(),
			timeoutMs: NPM_INSTALL_TIMEOUT_MS,
		});
		buildLog += `$ npm install --omit=dev (artifact ${RELEASE_SERVER_SUBDIR}/)\n${install.stdout}\n${install.stderr}\n`;
		if (install.timedOut) throw new ReleaseFailure("后端运行依赖安装超时（15 分钟）");
		if (install.code !== 0) throw new ReleaseFailure(`后端运行依赖安装失败（code=${install.code}）`);
	}
	return buildLog;
}

/**
 * Move a release out of 'building' into 'failed' and tell the conversation. Exported so the orphan
 * sweep (publish/orphan.ts) fails an abandoned release exactly the way a build error would: same
 * conditional UPDATE (so a release that finished in the meantime is untouched), same event, same log.
 */
export async function failRelease(
	deps: PublishDeps,
	releaseId: string,
	version: string,
	conversationId: string | null,
	error: string,
	buildLog: string | undefined,
): Promise<void> {
	const readable = truncateSummary(error, 1000);
	await deps.db
		.update(releases)
		.set({ state: "failed", buildLog: buildLog === undefined ? null : tailText(buildLog) || readable })
		.where(and(eq(releases.id, releaseId), eq(releases.state, "building")));
	if (conversationId !== null) {
		await deps.events.appendEvent({
			conversationId,
			type: "release.failed",
			payload: { releaseId, version, error: readable },
		});
	}
	deps.log.warn("release failed", { releaseId, error: readable });
}
