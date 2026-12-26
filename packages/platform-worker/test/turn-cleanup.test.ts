import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cancelKey, DEFAULT_SETTINGS, type GenerationJob, workspaceLockKey } from "@nexbuild/platform-shared";
import type { Queue } from "bullmq";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SkeletonPreinstallReport } from "../src/engine/scaffold.ts";
import { runGenerationTurn, type TurnRunDeps } from "../src/engine/turn-runner.ts";
import type { WorkerEnv } from "../src/lib/env.ts";
import { ShutdownRegistry } from "../src/lib/registry.ts";
import {
	createFakeDb,
	createFakeEvents,
	createFakeQueue,
	createFakeRedis,
	makeConversationRow,
	makeProjectRow,
	makeTurnRow,
	silentLog,
	tableNames,
} from "./helpers/fakes.ts";

const state = vi.hoisted(() => ({
	mode: "failed" as "failed" | "cancelled" | "completed" | "shutdown",
	onStart: () => {},
	listener: (_event: unknown) => {},
	resolvePreinstall: (_report: SkeletonPreinstallReport) => {},
	preinstall: Promise.resolve<SkeletonPreinstallReport>({
		copied: [],
		installed: [],
		skipped: [],
		failed: [],
		aborted: false,
		durationMs: 0,
	} satisfies SkeletonPreinstallReport),
	stop: vi.fn(async () => {}),
	kill: vi.fn(),
	unsubscribe: vi.fn(),
	timersAtStop: [] as number[],
}));

vi.mock("../src/engine/rpc-driver.ts", () => ({
	asWireEvent: (event: unknown) => event,
	startEngine: async () => {
		state.onStart();
		return {
			client: {
				onEvent: (listener: (event: unknown) => void) => {
					state.listener = listener;
					return state.unsubscribe;
				},
				abort: async () => {},
				newSession: async () => {
					if (state.mode !== "completed") throw new Error("test setup failed");
				},
				setModel: async () => {},
				setThinkingLevel: async () => {},
				getState: async () => ({}),
			},
			onProcessExit: () => {},
			sendCommand: (command: { id: string }) => {
				state.listener({ type: "response", id: command.id, success: true });
				state.listener({
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "完成" }] },
				});
				state.listener({ type: "agent_settled" });
				return true;
			},
			stop: state.stop,
			getStderr: () => "",
		};
	},
}));

vi.mock("../src/engine/scaffold.ts", () => ({
	loadTemplateForKey: async () => ({ skeletonKey: "react-node-sqlite", version: 1 }),
	workspaceNeedsSkeleton: async () => true,
	seedSkeleton: async () => {},
	startPreinstallSkeletonDependencies: () => ({ done: state.preinstall, kill: state.kill }),
	detectSeededSkeleton: async () => null,
	buildSkeletonPreamble: () => null,
	assembleTurnPrompt: (input: { userContent: string }) => input.userContent,
}));
vi.mock("../src/engine/artifact-store.ts", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	loadEffectiveArtifacts: async () => new Map(),
	resolveTurnArtifacts: async () => ({ refs: [], artifacts: [], frontendSkills: {}, systemPrompt: "" }),
	sha256Hex: () => "digest",
}));
vi.mock("../src/engine/frontend-skills.ts", () => ({
	materializeFrontendSkills: async () => {},
	buildFrontendSkillsPrompt: () => "",
}));
vi.mock("../src/engine/mcp-materialize.ts", () => ({ materializeMcpJson: async () => {} }));
vi.mock("../src/engine/turn-outcome.ts", () => ({ recordTurnOutcome: async () => {} }));
vi.mock("../src/engine/validate.ts", () => ({
	validateWorkspaceContract: async () => ({ kind: "ok", checkedReferences: 0 }),
}));
vi.mock("../src/engine/snapshot-finalizer.ts", () => ({
	waitForPendingFinalizer: async () => {},
	runSnapshotFinalizer: async () => {},
}));
vi.mock("../src/lib/settings.ts", () => ({
	loadSettings: async () => ({ ...DEFAULT_SETTINGS, turn_end_build_gate: false }),
}));

const turnId = "11111111-1111-1111-1111-111111111111";
const conversationId = "22222222-2222-2222-2222-222222222222";
const projectId = "44444444-4444-4444-4444-444444444444";
const temporaryDirectories: string[] = [];

beforeEach(() => {
	vi.useFakeTimers();
	vi.clearAllMocks();
	state.onStart = () => {};
	state.timersAtStop = [];
	state.preinstall = new Promise<SkeletonPreinstallReport>((resolve) => {
		state.resolvePreinstall = (report) => resolve(report);
	});
	state.stop.mockImplementation(async () => {
		state.timersAtStop.push(vi.getTimerCount());
	});
});

afterEach(async () => {
	state.resolvePreinstall({ copied: [], installed: [], skipped: [], failed: [], aborted: false, durationMs: 0 });
	vi.useRealTimers();
	for (const directory of temporaryDirectories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function harness() {
	const workspacesDir = await mkdtemp(join(tmpdir(), "nb-cleanup-test-"));
	temporaryDirectories.push(workspacesDir);
	const db = createFakeDb({
		[tableNames.turns]: [makeTurnRow({ id: turnId, conversationId, state: "queued" })],
		[tableNames.conversations]: [makeConversationRow({ id: conversationId, projectId })],
		[tableNames.projects]: [makeProjectRow({ id: projectId })],
		[tableNames.providers]: [
			{ id: "provider", name: "mock", enabled: true, api: "openai-completions", apiKeyCipher: null },
		],
		[tableNames.models]: [
			{ id: "model", providerId: "provider", modelId: "mock", enabled: true, isDefault: true, params: {} },
		],
		[tableNames.messages]: [{ turnId, role: "user", content: "说明当前应用", sequence: 1 }],
	});
	const redis = createFakeRedis();
	Object.assign(redis, { lrange: async () => [] });
	const registry = new ShutdownRegistry();
	if (state.mode === "cancelled")
		state.onStart = () => {
			redis.keyMap.set(cancelKey(turnId), "1");
		};
	if (state.mode === "shutdown")
		state.onStart = () => {
			registry.state.shuttingDown = true;
		};
	const env: WorkerEnv = {
		databaseUrl: "postgres://unused",
		dbPoolMax: 1,
		dbStatementTimeoutMs: 60000,
		redisUrl: "redis://unused",
		workspacesDir,
		releasesDir: join(workspacesDir, "releases"),
		snapshotsDir: join(workspacesDir, "snapshots"),
		runtimeMode: "process",
		workerConcurrency: 1,
		piCliPath: "/unused/pi.js",
		platformExtPath: "/unused/ext.ts",
		extraExtensionPaths: [],
		publicBaseUrl: "http://127.0.0.1",
		jwtSecret: "test",
		encryptionSecret: "test",
		nodeId: "default",
		previewHost: "worker",
		previewPortMin: 4100,
		previewPortMax: 4199,
		releasePortMin: 4300,
		releasePortMax: 4399,
		heartbeatFile: "/unused/alive",
		engineIdleTimeoutMs: 30000,
		interactionTimeoutMs: 30000,
		objectStore: null,
		objectStoreConfig: null,
		workspaceSnapshotEnabled: false,
		modelPriority: "user",
	};
	const deps: TurnRunDeps = {
		env,
		db: db.db,
		redis,
		registry,
		events: createFakeEvents(),
		log: silentLog,
		generationQueue: createFakeQueue() as unknown as Queue<GenerationJob>,
	};
	return { deps, db, redis };
}

describe("turn cleanup", () => {
	it.each(["failed", "cancelled", "shutdown", "completed"] as const)(
		"stops the engine before awaiting preinstall after %s",
		async (mode) => {
			state.mode = mode;
			const h = await harness();
			const running = runGenerationTurn(h.deps, { turnId, projectId, conversationId, attempt: 1 });
			await vi.waitFor(() => expect(state.stop, JSON.stringify(h.deps.events)).toHaveBeenCalledOnce(), {
				timeout: 5000,
			});
			expect(state.unsubscribe).toHaveBeenCalledOnce();
			expect(state.timersAtStop).toEqual([0]);
			expect(state.kill).toHaveBeenCalledTimes(mode === "completed" ? 0 : 1);
			expect(h.redis.keyMap.has(workspaceLockKey(projectId))).toBe(true);
			state.resolvePreinstall({
				copied: ["frontend"],
				installed: [],
				skipped: [],
				failed: [],
				aborted: false,
				durationMs: 100,
			});
			await running;
			expect(h.redis.keyMap.has(workspaceLockKey(projectId))).toBe(false);
			expect(h.db.rows(tableNames.turns)[0]?.state).toBe(mode === "shutdown" ? "running" : mode);
		},
	);
});
