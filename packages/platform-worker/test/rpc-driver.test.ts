import { RpcClient } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type EngineSpawnOptions, startEngine } from "../src/engine/rpc-driver.ts";

const rpc = vi.hoisted(() => ({
	start: vi.fn<() => Promise<void>>(),
	getState: vi.fn<() => Promise<unknown>>(),
	stop: vi.fn<() => Promise<void>>(),
	getStderr: vi.fn<() => string>(),
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({
	RpcClient: vi.fn(
		class {
			start = rpc.start;
			getState = rpc.getState;
			stop = rpc.stop;
			getStderr = rpc.getStderr;
		},
	),
}));

const options: EngineSpawnOptions = {
	cliPath: "/pi/cli.js",
	cwd: "/workspace",
	sessionsDir: "/workspace/.sessions",
	extensionPath: "/extensions/platform-ext.ts",
	provider: "probe",
	modelId: "fake",
	env: { PI_OFFLINE: "1" },
};

beforeEach(() => {
	vi.useFakeTimers();
	vi.resetAllMocks();
	rpc.start.mockResolvedValue();
	rpc.getState.mockResolvedValue({});
	rpc.stop.mockResolvedValue();
	rpc.getStderr.mockReturnValue("");
});

afterEach(() => {
	vi.useRealTimers();
});

describe("startEngine readiness", () => {
	it("waits for the state response before returning the engine handle", async () => {
		let resolveState: (state: unknown) => void = () => {};
		rpc.getState.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveState = resolve;
				}),
		);
		let ready = false;
		const started = startEngine(options).then((engine) => {
			ready = true;
			return engine;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(rpc.start).toHaveBeenCalledOnce();
		expect(rpc.getState).toHaveBeenCalledOnce();
		expect(ready).toBe(false);
		resolveState({});
		const engine = await started;
		expect(engine.client).toMatchObject(rpc);
		expect(rpc.stop).not.toHaveBeenCalled();
		expect(RpcClient).toHaveBeenCalledWith({
			cliPath: options.cliPath,
			cwd: options.cwd,
			provider: options.provider,
			model: options.modelId,
			args: ["--session-dir", options.sessionsDir, "--no-extensions", "-e", options.extensionPath],
			env: options.env,
		});
		await engine.stop();
		expect(rpc.stop).toHaveBeenCalledOnce();
	});

	it("allows cold startup to finish after three 30-second state response timeouts", async () => {
		const timeout = new Error("Timeout waiting for response to get_state. Stderr: ");
		for (let attempt = 0; attempt < 3; attempt++) {
			rpc.getState.mockImplementationOnce(
				() => new Promise((_, reject) => setTimeout(() => reject(timeout), 30_000)),
			);
		}
		const started = startEngine(options);
		await vi.advanceTimersByTimeAsync(90_000);
		await expect(started).resolves.toMatchObject({ client: rpc });
		expect(rpc.start).toHaveBeenCalledOnce();
		expect(rpc.getState).toHaveBeenCalledTimes(4);
		expect(rpc.stop).not.toHaveBeenCalled();
	});

	it("stops the child after the 120-second startup budget is exhausted", async () => {
		const timeout = new Error("Timeout waiting for response to get_state. Stderr: still initializing");
		rpc.getState.mockImplementation(() => new Promise((_, reject) => setTimeout(() => reject(timeout), 30_000)));
		const rejected = expect(startEngine(options)).rejects.toBe(timeout);
		await vi.advanceTimersByTimeAsync(119_999);
		expect(rpc.stop).not.toHaveBeenCalled();
		expect(rpc.getState).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(1);
		await rejected;
		expect(rpc.stop).toHaveBeenCalledOnce();
	});

	it.each([
		new Error("Agent process exited (code=1 signal=null). Stderr: startup failed"),
		new Error("Unknown command: get_state"),
		new Error("Timeout loading extension"),
		"unexpected failure",
	])("fails immediately and stops the child for a non-response-timeout error %s", async (error) => {
		rpc.getState.mockRejectedValueOnce(error);
		await expect(startEngine(options)).rejects.toBe(error);
		expect(rpc.getState).toHaveBeenCalledOnce();
		expect(rpc.stop).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("cleans up when starting the RPC client fails", async () => {
		const error = new Error("Agent process error: failed to spawn");
		rpc.start.mockRejectedValueOnce(error);
		await expect(startEngine(options)).rejects.toBe(error);
		expect(rpc.getState).not.toHaveBeenCalled();
		expect(rpc.stop).toHaveBeenCalledOnce();
	});

	it("preserves the startup failure when stopping the child also fails", async () => {
		const error = new Error("Invalid provider");
		rpc.getState.mockRejectedValueOnce(error);
		rpc.stop.mockRejectedValueOnce(new Error("Process cleanup failed"));
		await expect(startEngine(options)).rejects.toBe(error);
		expect(rpc.getState).toHaveBeenCalledOnce();
		expect(rpc.stop).toHaveBeenCalledOnce();
	});
});
