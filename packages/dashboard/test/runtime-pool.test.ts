import { EventEmitter } from "node:events";
import type { RpcClient } from "@dreb/coding-agent/rpc";
import { describe, expect, it, vi } from "vitest";
import { EventHub } from "../src/server/event-hub.js";
import { MAX_COMPLETED_BACKGROUND_AGENTS, RuntimePool } from "../src/server/runtime-pool.js";

/** Minimal fake RpcClient: event emitter + spied lifecycle methods. */
// biome-ignore lint/suspicious/noExportsInTest: shared with server.test.ts
export function makeFakeClient() {
	const emitter = new EventEmitter();
	const client = {
		isConnected: true,
		start: vi.fn(async () => {}),
		stop: vi.fn(async () => {}),
		onEvent: vi.fn((listener: (event: unknown) => void) => {
			emitter.on("event", listener);
			return () => emitter.off("event", listener);
		}),
		onExit: vi.fn((listener: (info: unknown) => void) => {
			emitter.on("exit", listener);
			return () => emitter.off("exit", listener);
		}),
		getMessages: vi.fn(async () => []),
		getState: vi.fn(async () => ({
			sessionId: "s1",
			tasks: [],
			thinkingLevel: "medium",
			availableThinkingLevels: ["off", "medium", "high"],
			isStreaming: false,
			isRetrying: false,
			retryAttempt: 0,
			isCompacting: false,
			steeringMode: "all",
			followUpMode: "one-at-a-time",
			autoCompactionEnabled: true,
			messageCount: 0,
			pendingMessageCount: 0,
		})),
		getDashboardSnapshot: vi.fn(async () => {
			emitter.emit("event", { type: "dashboard_snapshot_barrier", snapshotId: "snapshot-1" });
			return {
				snapshotId: "snapshot-1",
				state: {
					sessionId: "s1",
					tasks: [],
					thinkingLevel: "medium",
					isStreaming: false,
					isRetrying: false,
					retryAttempt: 0,
					isCompacting: false,
					steeringMode: "all",
					followUpMode: "one-at-a-time",
					autoCompactionEnabled: true,
					messageCount: 0,
					pendingMessageCount: 0,
				},
				messages: [],
				backgroundAgents: [],
			};
		}),
		getSessionStats: vi.fn(async () => ({
			sessionFile: undefined,
			sessionId: "s1",
			userMessages: 1,
			assistantMessages: 1,
			toolCalls: 0,
			toolResults: 0,
			totalMessages: 2,
			tokens: { input: 1200, output: 300, cacheRead: 40, cacheWrite: 5, total: 1545 },
			cost: 0.42,
			subagentCost: 0.17,
		})),
		getPerformanceStats: vi.fn(async () => ({
			models: [
				{
					provider: "test",
					modelId: "m1",
					rolling: { median: 41, mean: 42, count: 4 },
					delta: {
						baselineMedian: 41,
						recentMedian: 41,
						percentDelta: 0,
						direction: "stable" as const,
						baselineCount: 4,
						recentCount: 4,
					},
				},
			],
		})),
		getResources: vi.fn(async () => ({
			contextFiles: [{ path: "/tmp/AGENTS.md" }],
			skills: [{ name: "review", description: "Review code" }],
			extensions: [{ name: "demo", path: "/tmp/ext.ts" }],
			promptTemplates: [{ name: "plan", description: "Plan work" }],
			systemPromptPresent: true,
		})),
		getCommands: vi.fn(async () => [
			{ name: "skill:review", description: "Review code", source: "skill" },
			{ name: "plan", description: "Plan work", source: "prompt" },
			{ name: "fork", description: "Create a fork", source: "builtin", dashboard: true },
			{ name: "copy", description: "Copy", source: "builtin", dashboard: false },
			{ name: "hotkeys", description: "Show hotkeys", source: "builtin", dashboard: false },
			{ name: "buddy", description: "Toggle buddy mode", source: "builtin", dashboard: false },
		]),
		getGitBranch: vi.fn(async () => "feature/test"),
		getDailyCost: vi.fn(async () => ({ cost: 1.23, main: 1.0, subagent: 0.23 })),
		getAvailableModels: vi.fn(async () => [
			{ provider: "test", id: "m1", name: "Test Model", contextWindow: 200000, reasoning: false },
		]),
		setModel: vi.fn(async (provider: string, id: string) => ({ provider, id })),
		setThinkingLevel: vi.fn(async () => {}),
		getSettings: vi.fn(async () => ({
			defaultProvider: "test",
			defaultModel: "m1",
			steeringMode: "all",
			followUpMode: "one-at-a-time",
			compactionEnabled: true,
			retryEnabled: true,
			autoLoadNestedContext: false,
			trustedContextFolders: [],
			effectiveTrustedContextRoots: [],
			resolvedScopedModels: [],
			scopeWarnings: [],
			hasProjectEnabledModelsOverride: false,
			enabledModelsSource: "default" as const,
		})),
		setSettings: vi.fn(async (settings: Record<string, unknown>) => ({
			defaultProvider: "test",
			defaultModel: "m1",
			steeringMode: "all",
			followUpMode: "one-at-a-time",
			compactionEnabled: true,
			retryEnabled: true,
			autoLoadNestedContext: false,
			trustedContextFolders: [],
			effectiveTrustedContextRoots: [],
			resolvedScopedModels: [],
			scopeWarnings: [],
			hasProjectEnabledModelsOverride: false,
			enabledModelsSource: "default" as const,
			...settings,
		})),
		evaluateContextTrust: vi.fn(async (path: string) => ({ canonicalTarget: path, state: "untrusted" as const })),
		trustContextFolder: vi.fn(async (path: string) => ({
			evaluation: { canonicalTarget: path, state: "trusted-root" as const, grantingRoot: path },
			settings: {
				autoLoadNestedContext: false,
				trustedContextFolders: [path],
				effectiveTrustedContextRoots: [path],
				steeringMode: "all" as const,
				followUpMode: "one-at-a-time" as const,
				compactionEnabled: true,
				retryEnabled: true,
			},
			addedRoot: path,
		})),
		untrustContextFolder: vi.fn(async (path: string) => ({
			evaluation: { canonicalTarget: path, state: "untrusted" as const },
			settings: {
				autoLoadNestedContext: false,
				trustedContextFolders: [],
				effectiveTrustedContextRoots: [],
				steeringMode: "all" as const,
				followUpMode: "one-at-a-time" as const,
				compactionEnabled: true,
				retryEnabled: true,
			},
			removedRoot: path,
		})),
		removeTrustedContextFolder: vi.fn(async (path: string) => ({
			settings: {
				autoLoadNestedContext: false,
				trustedContextFolders: [],
				effectiveTrustedContextRoots: [],
				steeringMode: "all" as const,
				followUpMode: "one-at-a-time" as const,
				compactionEnabled: true,
				retryEnabled: true,
			},
			removedFolder: path,
		})),
		listAgentTypes: vi.fn(async () => [{ name: "Explore", description: "Explore the codebase" }]),
		getLastAssistantText: vi.fn(async () => "last assistant activity preview"),
		listBackgroundAgents: vi.fn(async () => [] as unknown[]),
		getPendingMessages: vi.fn(async () => ({ steering: ["queued steer"], followUp: ["queued follow"] })),
		clearPendingMessages: vi.fn(async () => ({ steering: ["queued steer"], followUp: ["queued follow"] })),
		newSession: vi.fn(async () => ({ cancelled: false })),
		reload: vi.fn(async () => {}),
		dream: vi.fn(async () => ({ message: "Dream completed" })),
		importJsonl: vi.fn(async () => ({ cancelled: false })),
		getTree: vi.fn(async () => ({ roots: [], leafId: null })),
		navigateTree: vi.fn(async () => ({ cancelled: false })),
		getForkMessages: vi.fn(async () => []),
		fork: vi.fn(async () => ({ text: "", cancelled: false })),
		listSessions: vi.fn(async () => []),
		switchSession: vi.fn(async () => ({ cancelled: false })),
		setSessionName: vi.fn(async (_name: string, _options?: { sessionPath?: string }) => {}),
		generateSessionTitle: vi.fn(async (_sessionPath: string) => ({ title: "Generated title" })),
		prompt: vi.fn(async () => {}),
		steer: vi.fn(async () => {}),
		followUp: vi.fn(async () => {}),
		abortBackgroundAgent: vi.fn(async (_agentId: string) => {}),
		abortCompaction: vi.fn(async () => {}),
		abortRetry: vi.fn(async () => {}),
		emit: (event: Record<string, unknown>) => emitter.emit("event", event),
		emitExit: (info: Record<string, unknown>) => emitter.emit("exit", info),
	};
	return client as unknown as RpcClient & {
		emit: (e: Record<string, unknown>) => void;
		emitExit: (e: Record<string, unknown>) => void;
	};
}

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function makePool() {
	const clients: Array<ReturnType<typeof makeFakeClient>> = [];
	const pool = new RuntimePool({
		cliPath: "/fake/cli.js",
		clientFactory: () => {
			const client = makeFakeClient();
			clients.push(client);
			return client;
		},
	});
	return { pool, clients };
}

describe("RuntimePool", () => {
	it("creates runtimes with unique keys and starts their clients", async () => {
		const { pool, clients } = makePool();
		const a = await pool.create("/tmp");
		const b = await pool.create("/tmp");
		expect(a.key).not.toBe(b.key);
		expect(clients).toHaveLength(2);
		expect(clients[0].start).toHaveBeenCalled();
		expect(pool.list()).toHaveLength(2);
	});

	it("gives setup, worker, and guard runtimes normal session args with isolated transcripts", async () => {
		const argsOf: string[][] = [];
		const pool = new RuntimePool({
			cliPath: "/fake/cli.js",
			clientFactory: (options) => {
				argsOf.push(options.args);
				const client = makeFakeClient();
				(client as unknown as Record<string, unknown>).configureAutomation = vi.fn(async () => {});
				vi.mocked(client.getState).mockResolvedValue({
					sessionId: "s1",
					sessionFile: "/tmp/session.jsonl",
				} as never);
				return client;
			},
		});
		const sessionDir = "/tmp/automation-sessions";
		await pool.create("/tmp");
		await pool.create("/tmp/setup", undefined, { sessionDir, owner: "owner-1" });
		const spec = { provider: "p", model: "m", tools: ["ls"] };
		await pool.startAutomationChild("/tmp/work", "orchestrator", spec, sessionDir);
		await pool.startAutomationChild("/tmp/work", "guard", spec, sessionDir);

		const automationArgs = [...argsOf[0], "--session-dir", sessionDir];
		// Unattended roles are named at spawn, before extensions run session_start; setup is not.
		expect(argsOf.slice(1)).toEqual([
			automationArgs,
			[...automationArgs, "--automation-role", "orchestrator"],
			[...automationArgs, "--automation-role", "guard"],
		]);
		await pool.stopAll();
	});

	it("closes a replacement automation runtime if Stop arrives during configuration", async () => {
		const restoring = Promise.withResolvers<void>();
		const finishConfiguration = Promise.withResolvers<void>();
		const file = "/work/guard.jsonl";
		const clients = [0, 1].map((i) =>
			Object.assign(makeFakeClient(), {
				configureAutomation: vi.fn(async () => {
					if (i === 1) {
						restoring.resolve();
						await finishConfiguration.promise;
					}
				}),
				automationTurn: vi.fn(async () => ({})),
			}),
		);
		for (const client of clients) {
			vi.mocked(client.getState).mockResolvedValue({ sessionId: "guard-id", sessionFile: file } as never);
		}
		const factory = vi.fn().mockReturnValueOnce(clients[0]).mockReturnValueOnce(clients[1]);
		const pool = new RuntimePool({ clientFactory: factory });
		const spec = { provider: "p", model: "m", tools: ["read"] };
		const child = await pool.startAutomationChild("/work", "guard", spec, "/sessions", "owner-1");
		Object.assign(clients[0], { isConnected: false });
		const turn = expect(child.turn("Resume", undefined, true)).rejects.toThrow(/session is closed/);
		await restoring.promise;
		const stopped = child.close();
		finishConfiguration.resolve();
		await stopped;
		await turn;
		expect(clients[1].configureAutomation).toHaveBeenCalledWith({
			...spec,
			role: "guard",
			resumeSessionId: "guard-id",
		});
		expect(factory.mock.calls[1][0]).toMatchObject({
			cwd: "/work",
			args: expect.arrayContaining(["--session", file]),
		});
		expect(clients[1].automationTurn).not.toHaveBeenCalled();
		expect(clients[1].stop).toHaveBeenCalledOnce();
		expect(pool.list()).toEqual([]);
		await pool.stopAll();
	});

	it("reports compactions from the role's current runtime, describes its role, and stops at close", async () => {
		const file = "/work/orchestrator.jsonl";
		const clients = [0, 1].map(() =>
			Object.assign(makeFakeClient(), {
				configureAutomation: vi.fn(async () => {}),
				automationTurn: vi.fn(async () => ({})),
			}),
		);
		for (const client of clients) {
			vi.mocked(client.getState).mockResolvedValue({ sessionId: "work-id", sessionFile: file } as never);
		}
		const other = makeFakeClient();
		const factory = vi
			.fn()
			.mockReturnValueOnce(clients[0])
			.mockReturnValueOnce(other)
			.mockReturnValueOnce(clients[1]);
		const pool = new RuntimePool({ clientFactory: factory });
		const compacted = vi.fn();
		const spec = { provider: "p", model: "m", tools: ["read"] };
		const child = await pool.startAutomationChild("/work", "orchestrator", spec, "/sessions", "owner-1", compacted);
		await pool.create("/other");
		expect(await child.describe()).toMatchObject({ automationRole: "orchestrator" });
		other.emit({ type: "auto_compaction_end", result: {} });
		clients[0].emit({ type: "auto_compaction_start", reason: "threshold" });
		expect(compacted).not.toHaveBeenCalled();
		clients[0].emit({ type: "auto_compaction_end", result: {} });
		expect(compacted).toHaveBeenCalledOnce();
		// A crashed child reopens on the next turn; the hook follows the replacement.
		Object.assign(clients[0], { isConnected: false });
		await child.turn("Continue", true);
		clients[1].emit({ type: "auto_compaction_end", result: {} });
		expect(compacted).toHaveBeenCalledTimes(2);
		await child.close();
		clients[1].emit({ type: "auto_compaction_end", result: {} });
		expect(compacted).toHaveBeenCalledTimes(2);
		await pool.stopAll();
	});

	it("publishes confirmed model and thinking mutations without committing failures", async () => {
		vi.useFakeTimers();
		try {
			const { pool, clients } = makePool();
			const handle = await pool.create("/tmp");
			await vi.runAllTimersAsync();
			const snapshots = vi.fn();
			pool.onFleetSnapshot(snapshots);

			await expect(pool.setModel(handle, "test", "new-model")).resolves.toEqual({
				model: { provider: "test", id: "new-model" },
				thinkingLevel: "medium",
				availableThinkingLevels: ["off", "medium", "high"],
				settingsRevision: 1,
			});
			await expect(pool.setThinkingLevel(handle, "high")).resolves.toEqual({
				ok: true,
				settingsRevision: 2,
			});
			await vi.runAllTimersAsync();

			expect(clients[0].setModel).toHaveBeenCalledWith("test", "new-model");
			expect(clients[0].setThinkingLevel).toHaveBeenCalledWith("high");
			expect(snapshots).toHaveBeenCalledOnce();
			expect(snapshots.mock.calls[0]?.[0].runtimes[0]).toMatchObject({
				settingsRevision: 2,
				state: {
					model: { provider: "test", id: "new-model" },
					thinkingLevel: "high",
				},
			});

			vi.mocked(clients[0].setModel).mockRejectedValueOnce(new Error("model failed"));
			vi.mocked(clients[0].setThinkingLevel).mockRejectedValueOnce(new Error("thinking failed"));
			await expect(pool.setModel(handle, "test", "bad-model")).rejects.toThrow("model failed");
			await expect(pool.setThinkingLevel(handle, "low")).rejects.toThrow("thinking failed");
			await vi.runAllTimersAsync();

			expect(snapshots).toHaveBeenCalledOnce();
			expect(pool.fleetSnapshot()[0]?.state).toMatchObject({
				model: { provider: "test", id: "new-model" },
				thinkingLevel: "high",
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("pairs a dashboard snapshot with its explicit EventHub barrier", async () => {
		const { pool, clients } = makePool();
		const handle = await pool.create("/tmp");
		pool.recordDashboardBarrier(handle.key, "snapshot-1", 42);

		await expect(pool.snapshotDashboard(handle)).resolves.toMatchObject({
			key: handle.key,
			barrierSeq: 42,
			snapshot: { snapshotId: "snapshot-1", state: { tasks: [] } },
		});
		expect(clients[0].getDashboardSnapshot).toHaveBeenCalledOnce();
	});

	it("does not treat dashboard snapshot hydration as runtime activity", async () => {
		let now = 100;
		const clients: Array<ReturnType<typeof makeFakeClient>> = [];
		const pool = new RuntimePool({
			cliPath: "/fake/cli.js",
			now: () => now,
			clientFactory: () => {
				const client = makeFakeClient();
				clients.push(client);
				return client;
			},
		});
		const handle = await pool.create("/tmp");
		const listener = vi.fn((key: string, event: Record<string, unknown>) => {
			if (event.type === "dashboard_snapshot_barrier" && typeof event.snapshotId === "string") {
				pool.recordDashboardBarrier(key, event.snapshotId, 42);
			}
		});
		pool.onEvent(listener);
		const lastActivity = handle.lastActivity;
		now = 200;

		await pool.snapshotDashboard(handle);

		expect(listener).toHaveBeenCalledWith(handle.key, {
			type: "dashboard_snapshot_barrier",
			snapshotId: "snapshot-1",
		});
		expect(handle.lastActivity).toBe(lastActivity);

		clients[0].emit({ type: "agent_start" });
		expect(handle.lastActivity).toBe(200);
	});

	it("refreshes the event-derived state baseline from a successful dashboard snapshot", async () => {
		const { pool, clients } = makePool();
		const handle = await pool.create("/tmp");
		clients[0].emit({ type: "message_start" });
		expect(pool.fleetSnapshot()[0]?.state.messageCount).toBe(1);
		pool.recordDashboardBarrier(handle.key, "snapshot-1", 42);

		await pool.snapshotDashboard(handle);

		expect(pool.fleetSnapshot()[0]?.state.messageCount).toBe(0);
	});

	it("namespaces equal snapshot ids by runtime", async () => {
		const { pool, clients } = makePool();
		const first = await pool.create("/tmp/first");
		const second = await pool.create("/tmp/second");
		pool.recordDashboardBarrier(first.key, "req_5", 10);
		pool.recordDashboardBarrier(second.key, "req_5", 20);
		for (const client of clients) {
			vi.mocked(client.getDashboardSnapshot as any).mockResolvedValueOnce({
				snapshotId: "req_5",
				state: { tasks: [] },
				messages: [],
				backgroundAgents: [],
			});
		}

		const [firstSnapshot, secondSnapshot] = await Promise.all([
			pool.snapshotDashboard(first),
			pool.snapshotDashboard(second),
		]);
		expect(firstSnapshot.barrierSeq).toBe(10);
		expect(secondSnapshot.barrierSeq).toBe(20);
	});

	it("rejects a snapshot that was not preceded by its barrier", async () => {
		const { pool, clients } = makePool();
		const handle = await pool.create("/tmp");
		vi.mocked(clients[0].getDashboardSnapshot as any).mockResolvedValueOnce({
			snapshotId: "missing",
			state: {},
			messages: [],
			backgroundAgents: [],
		});
		await expect(pool.snapshotDashboard(handle)).rejects.toThrow("without its ordering barrier");
	});

	it("bounds and expires unclaimed dashboard snapshot barriers", async () => {
		let now = 0;
		const clients: Array<ReturnType<typeof makeFakeClient>> = [];
		const pool = new RuntimePool({
			cliPath: "/fake/cli.js",
			dashboardBarrierLimit: 2,
			dashboardBarrierTtlMs: 10,
			now: () => now,
			clientFactory: () => {
				const client = makeFakeClient();
				clients.push(client);
				return client;
			},
		});
		const handle = await pool.create("/tmp");
		pool.recordDashboardBarrier(handle.key, "oldest", 1);
		pool.recordDashboardBarrier(handle.key, "middle", 2);
		pool.recordDashboardBarrier(handle.key, "newest", 3);

		vi.mocked(clients[0].getDashboardSnapshot as any).mockResolvedValueOnce({
			snapshotId: "oldest",
			state: {},
			messages: [],
			backgroundAgents: [],
		});
		await expect(pool.snapshotDashboard(handle)).rejects.toThrow("without its ordering barrier");

		vi.mocked(clients[0].getDashboardSnapshot as any).mockResolvedValueOnce({
			snapshotId: "newest",
			state: {},
			messages: [],
			backgroundAgents: [],
		});
		await expect(pool.snapshotDashboard(handle)).resolves.toMatchObject({ barrierSeq: 3 });
		vi.mocked(clients[0].getDashboardSnapshot as any).mockResolvedValueOnce({
			snapshotId: "newest",
			state: {},
			messages: [],
			backgroundAgents: [],
		});
		await expect(pool.snapshotDashboard(handle)).rejects.toThrow("without its ordering barrier");

		pool.recordDashboardBarrier(handle.key, "expired", 4);
		now = 11;
		vi.mocked(clients[0].getDashboardSnapshot as any).mockResolvedValueOnce({
			snapshotId: "expired",
			state: {},
			messages: [],
			backgroundAgents: [],
		});
		await expect(pool.snapshotDashboard(handle)).rejects.toThrow("without its ordering barrier");
	});

	it("stops and removes runtimes", async () => {
		const { pool, clients } = makePool();
		const handle = await pool.create("/tmp");
		expect(await pool.stop(handle.key)).toBe(true);
		expect(clients[0].stop).toHaveBeenCalled();
		expect(pool.list()).toHaveLength(0);
		expect(await pool.stop(handle.key)).toBe(false);
	});

	it("findBySessionFile() matches each runtime's authoritative session file after resolve()", async () => {
		const { pool, clients } = makePool();
		await pool.create("/tmp/a");
		const owner = await pool.create("/tmp/b", "/sessions/resumed.jsonl");
		const baseState = await clients[1].getState();
		// The runtime moved on from its resume path; only its current file is owned.
		vi.mocked(clients[1].getState).mockResolvedValue({
			...baseState,
			sessionFile: "/sessions/sub/../current.jsonl",
		} as any);

		await expect(pool.findBySessionFile("/sessions/current.jsonl")).resolves.toBe(owner);
		await expect(pool.findBySessionFile("/sessions/resumed.jsonl")).resolves.toBeUndefined();
		await expect(pool.findBySessionFile("/sessions/other.jsonl")).resolves.toBeUndefined();
	});

	it("findBySessionFile() uses the last known session file when a runtime cannot answer", async () => {
		const { pool, clients } = makePool();
		const owner = await pool.create("/tmp/a", "/sessions/resumed.jsonl");
		vi.mocked(clients[0].getState).mockRejectedValue(new Error("RPC process not running"));

		await expect(pool.findBySessionFile("/sessions/resumed.jsonl")).resolves.toBe(owner);
	});

	it("findBySessionFile() waits for a runtime still resuming the file and returns it", async () => {
		const start = deferred<void>();
		const clients: Array<ReturnType<typeof makeFakeClient>> = [];
		const pool = new RuntimePool({
			cliPath: "/fake/cli.js",
			clientFactory: () => {
				const client = makeFakeClient();
				vi.mocked(client.start).mockReturnValue(start.promise);
				vi.mocked(client.getState).mockResolvedValue({ sessionFile: "/sessions/one.jsonl" } as any);
				clients.push(client);
				return client;
			},
		});
		// The child was spawned with --session and has loaded the file, but is not listed yet.
		const resuming = pool.create("/tmp/a", "/sessions/one.jsonl");
		let settled = false;
		const lookup = pool.findBySessionFile("/sessions/sub/../one.jsonl").finally(() => {
			settled = true;
		});

		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(settled).toBe(false);
		start.resolve();

		const owner = await resuming;
		await expect(lookup).resolves.toBe(owner);
	});

	it("findBySessionFile() does not wait for a runtime resuming a different file", async () => {
		const start = deferred<void>();
		const pool = new RuntimePool({
			cliPath: "/fake/cli.js",
			clientFactory: () => {
				const client = makeFakeClient();
				vi.mocked(client.start).mockReturnValue(start.promise);
				return client;
			},
		});
		const resuming = pool.create("/tmp/a", "/sessions/other.jsonl");

		await expect(pool.findBySessionFile("/sessions/one.jsonl")).resolves.toBeUndefined();
		start.resolve();
		await resuming;
	});

	it("findBySessionFile() looks again when a runtime is listed during the state round trip", async () => {
		const { pool, clients } = makePool();
		await pool.create("/tmp/slow");
		const slowState = deferred<unknown>();
		vi.mocked(clients[0].getState).mockReturnValue(slowState.promise as any);

		const lookup = pool.findBySessionFile("/sessions/one.jsonl");
		// While the first runtime is still answering, another resumes the file and finishes starting.
		const owner = await pool.create("/tmp/fast", "/sessions/one.jsonl");
		vi.mocked(clients[1].getState).mockResolvedValue({ sessionFile: "/sessions/one.jsonl" } as any);
		slowState.resolve({ sessionFile: "/sessions/elsewhere.jsonl" });

		await expect(lookup).resolves.toBe(owner);
	});

	it("findBySessionFile() never returns a utility runtime", async () => {
		const { pool, clients } = makePool();
		await pool.ensureUtilityRuntime("/tmp/utility");
		const baseState = await clients[0].getState();
		vi.mocked(clients[0].getState).mockResolvedValue({ ...baseState, sessionFile: "/sessions/one.jsonl" } as any);

		await expect(pool.findBySessionFile("/sessions/one.jsonl")).resolves.toBeUndefined();
		expect(clients[0].getState).toHaveBeenCalledTimes(1);
	});

	it("stopAll() stops session runtimes and utility runtimes", async () => {
		const { pool, clients } = makePool();
		await pool.create("/tmp/a");
		await pool.create("/tmp/b");
		await pool.ensureUtilityRuntime("/tmp/utility");

		await pool.stopAll();

		expect(clients).toHaveLength(3);
		expect(clients[0].stop).toHaveBeenCalled();
		expect(clients[1].stop).toHaveBeenCalled();
		expect(clients[2].stop).toHaveBeenCalled();
		expect(pool.list()).toHaveLength(0);
	});

	it("stop() publishes runtime_removed but stopAll() does not", async () => {
		const { pool } = makePool();
		const seen: Array<[string, Record<string, unknown>]> = [];
		pool.onEvent((key, event) => seen.push([key, event]));
		const stopped = await pool.create("/tmp/stopped");
		await pool.create("/tmp/shutdown");

		expect(await pool.stop(stopped.key)).toBe(true);
		expect(seen).toEqual([[stopped.key, { type: "runtime_removed" }]]);

		seen.length = 0;
		await pool.stopAll();
		expect(seen).toEqual([]);
	});

	it("stopAll() stops in-flight runtime startup and does not register it", async () => {
		const start = deferred<void>();
		const clients: Array<ReturnType<typeof makeFakeClient>> = [];
		const pool = new RuntimePool({
			cliPath: "/fake/cli.js",
			clientFactory: () => {
				const client = makeFakeClient();
				vi.mocked(client.start).mockReturnValue(start.promise);
				clients.push(client);
				return client;
			},
		});
		const createPromise = pool.create("/tmp/slow");

		const stopPromise = pool.stopAll();
		expect(clients[0].stop).toHaveBeenCalled();
		start.resolve();

		await expect(createPromise).rejects.toThrow(/closing/i);
		await stopPromise;
		expect(pool.list()).toHaveLength(0);
	});

	it("stopAll() stops in-flight utility startup and does not cache it", async () => {
		const start = deferred<void>();
		const clients: Array<ReturnType<typeof makeFakeClient>> = [];
		const pool = new RuntimePool({
			cliPath: "/fake/cli.js",
			clientFactory: () => {
				const client = makeFakeClient();
				vi.mocked(client.start).mockReturnValue(start.promise);
				clients.push(client);
				return client;
			},
		});
		const utilityPromise = pool.ensureUtilityRuntime("/tmp/utility");

		const stopPromise = pool.stopAll();
		expect(clients[0].stop).toHaveBeenCalled();
		start.resolve();

		await expect(utilityPromise).rejects.toThrow(/closing/i);
		await stopPromise;
		expect(pool.list()).toHaveLength(0);
	});

	it("ensureUtilityRuntime() retries after a startup failure", async () => {
		const clients: Array<ReturnType<typeof makeFakeClient>> = [];
		let first = true;
		const pool = new RuntimePool({
			cliPath: "/fake/cli.js",
			clientFactory: () => {
				const client = makeFakeClient();
				if (first) {
					first = false;
					vi.mocked(client.start).mockRejectedValueOnce(new Error("start failed"));
				}
				clients.push(client);
				return client;
			},
		});

		await expect(pool.ensureUtilityRuntime("/tmp/utility")).rejects.toThrow("start failed");
		const handle = await pool.ensureUtilityRuntime("/tmp/utility");

		expect(clients).toHaveLength(2);
		expect(handle.client).toBe(clients[1]);
	});

	it("ensureUtilityRuntime() deduplicates concurrent starts for the same cwd", async () => {
		const start = deferred<void>();
		const clients: Array<ReturnType<typeof makeFakeClient>> = [];
		const pool = new RuntimePool({
			cliPath: "/fake/cli.js",
			clientFactory: () => {
				const client = makeFakeClient();
				vi.mocked(client.start).mockReturnValue(start.promise);
				clients.push(client);
				return client;
			},
		});
		const first = pool.ensureUtilityRuntime("/tmp/utility");
		const second = pool.ensureUtilityRuntime("/tmp/utility");
		start.resolve();

		const firstHandle = await first;
		await expect(second).resolves.toBe(firstHandle);
		expect(clients).toHaveLength(1);
	});

	it("publishes a terminal event and records a runtime error when the RPC child exits", async () => {
		const logs: string[] = [];
		const clients: Array<ReturnType<typeof makeFakeClient>> = [];
		const pool = new RuntimePool({
			cliPath: "/fake/cli.js",
			logger: (line) => logs.push(line),
			clientFactory: () => {
				const client = makeFakeClient();
				clients.push(client);
				return client;
			},
		});
		const hub = new EventHub();
		const envelopes: ReturnType<EventHub["publish"]>[] = [];
		pool.onEvent((key, event) => envelopes.push(hub.publish(key, event)));
		const handle = await pool.create("/tmp");

		clients[0].emitExit({ code: 137, signal: "SIGKILL" });

		expect(handle.error).toBe("RPC process exited (code 137, signal SIGKILL)");
		expect(handle.attention.get("error")).toBe(handle.error);
		expect(envelopes).toHaveLength(1);
		expect(envelopes[0]).toMatchObject({
			seq: 1,
			key: handle.key,
			event: {
				type: "agent_end",
				aborted: true,
				errorMessage: "RPC process exited (code 137, signal SIGKILL)",
			},
		});
		expect(logs.join("\n")).toContain("RPC process exited");
	});

	it("surfaces the captured stderr tail in the exit diagnostic (issue 495)", async () => {
		const clients: Array<ReturnType<typeof makeFakeClient>> = [];
		const pool = new RuntimePool({
			cliPath: "/fake/cli.js",
			logger: () => {},
			clientFactory: () => {
				const client = makeFakeClient();
				clients.push(client);
				return client;
			},
		});
		const handle = await pool.create("/tmp");

		const tail =
			"Fatal: stdout write queue exceeded 16777216 bytes with no drain progress for 30000 ms.\nAborted to protect the dashboard.\n";
		clients[0].emitExit({ code: 1, signal: null, stderrTail: tail });

		expect(handle.error).toBe(`RPC process exited (code 1, signal null). Stderr tail: ${tail.trim()}`);
	});

	it("tags events with the runtime key", async () => {
		const { pool, clients } = makePool();
		const handle = await pool.create("/tmp");
		const seen: Array<[string, unknown]> = [];
		pool.onEvent((key, event) => seen.push([key, event]));
		clients[0].emit({ type: "agent_start" });
		expect(seen).toEqual([[handle.key, { type: "agent_start" }]]);
	});

	it("tracks needs-attention from extension UI requests and clears when handled", async () => {
		const { pool, clients } = makePool();
		const handle = await pool.create("/tmp");
		clients[0].emit({ type: "extension_ui_request", id: "u1", method: "confirm" });
		expect(handle.attention.size).toBe(1);
		clients[0].emit({ type: "extension_ui_response_handled", id: "u1" });
		expect(handle.attention.size).toBe(0);
	});

	it("tracks needs-attention from an ask_user request and clears when handled", async () => {
		const { pool, clients } = makePool();
		const handle = await pool.create("/tmp");
		// The `ask` method must be in the needs-attention allowlist just like the
		// other blocking dialog methods, so fleet snapshots surface an open
		// ask_user question.
		clients[0].emit({ type: "extension_ui_request", id: "ask-1", method: "ask" });
		expect(handle.attention.get("ui:ask-1")).toBe("extension ask awaiting response");
		clients[0].emit({ type: "extension_ui_response_handled", id: "ask-1" });
		expect(handle.attention.size).toBe(0);
	});

	it("tracks needs-attention from parent_paused and clears on agent_end", async () => {
		const { pool, clients } = makePool();
		const handle = await pool.create("/tmp");
		clients[0].emit({ type: "parent_paused_for_background_agents", runningAgentCount: 2 });
		expect(handle.attention.has("paused")).toBe(true);
		clients[0].emit({ type: "agent_end" });
		expect(handle.attention.has("paused")).toBe(false);
	});

	it("records and projects an agent_end error in the fleet snapshot", async () => {
		vi.useFakeTimers();
		try {
			const { pool, clients } = makePool();
			const handle = await pool.create("/tmp");
			const snapshots: unknown[] = [];
			pool.onFleetSnapshot((event) => snapshots.push(event));

			// Drain registration and a streaming-state snapshot so agent_end must
			// project the transition back to a stopped state.
			await vi.advanceTimersByTimeAsync(200);
			clients[0].emit({ type: "agent_start" });
			await vi.advanceTimersByTimeAsync(200);
			snapshots.length = 0;

			clients[0].emit({ type: "agent_end", errorMessage: "OOM" });

			expect(handle.error).toBe("OOM");
			expect(handle.attention.get("error")).toBe("OOM");

			await vi.advanceTimersByTimeAsync(200);
			expect(snapshots).toEqual([
				{
					type: "fleet_snapshot",
					runtimes: [
						expect.objectContaining({
							key: handle.key,
							error: "OOM",
							needsAttention: true,
							state: expect.objectContaining({ isStreaming: false }),
						}),
					],
				},
			]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("projects provider message failures to fleet state and clears them when retry starts", async () => {
		vi.useFakeTimers();
		try {
			const { pool, clients } = makePool();
			const handle = await pool.create("/tmp");
			const snapshots: unknown[] = [];
			pool.onFleetSnapshot((event) => snapshots.push(event));
			await vi.advanceTimersByTimeAsync(200);
			snapshots.length = 0;

			clients[0].emit({
				type: "message_end",
				message: {
					role: "assistant",
					stopReason: "error",
					errorMessage: "provider overloaded",
					content: [{ type: "text", text: "partial" }],
				},
			});
			expect(handle.error).toBe("provider overloaded");
			expect(handle.attention.get("error")).toBe("provider overloaded");
			await vi.advanceTimersByTimeAsync(200);
			expect(snapshots.at(-1)).toMatchObject({
				type: "fleet_snapshot",
				runtimes: [expect.objectContaining({ error: "provider overloaded", needsAttention: true })],
			});

			clients[0].emit({
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 3,
				errorMessage: "provider overloaded",
			});
			expect(handle.error).toBeUndefined();
			expect(handle.attention.has("error")).toBe(false);
			expect(handle.lastState).toMatchObject({ isRetrying: true, retryAttempt: 1 });
			await vi.advanceTimersByTimeAsync(200);
			expect(snapshots.at(-1)).toMatchObject({
				type: "fleet_snapshot",
				runtimes: [
					expect.objectContaining({
						state: expect.objectContaining({ isRetrying: true, retryAttempt: 1 }),
					}),
				],
			});
			expect(snapshots.at(-1)).toMatchObject({
				runtimes: [expect.not.objectContaining({ error: expect.anything() })],
			});

			clients[0].emit({ type: "auto_retry_end", success: true, attempt: 1 });
			expect(handle.lastState).toMatchObject({ isRetrying: false, retryAttempt: 0 });
		} finally {
			vi.useRealTimers();
		}
	});

	it("clears provisional provider errors during overflow compaction and preserves final compaction failures", async () => {
		vi.useFakeTimers();
		try {
			const { pool, clients } = makePool();
			const handle = await pool.create("/tmp");
			const snapshots: unknown[] = [];
			pool.onFleetSnapshot((event) => snapshots.push(event));
			await vi.advanceTimersByTimeAsync(200);
			snapshots.length = 0;

			clients[0].emit({
				type: "message_end",
				message: { role: "assistant", stopReason: "error", errorMessage: "context overflow" },
			});
			clients[0].emit({ type: "auto_compaction_start", reason: "overflow" });

			expect(handle.error).toBeUndefined();
			expect(handle.attention.has("error")).toBe(false);
			expect(handle.lastState?.isCompacting).toBe(true);
			await vi.advanceTimersByTimeAsync(200);
			expect(snapshots.at(-1)).toMatchObject({
				type: "fleet_snapshot",
				runtimes: [
					expect.objectContaining({
						key: handle.key,
						needsAttention: false,
						state: expect.objectContaining({ isCompacting: true }),
					}),
				],
			});
			expect(snapshots.at(-1)).toMatchObject({
				runtimes: [expect.not.objectContaining({ error: expect.anything() })],
			});

			clients[0].emit({
				type: "auto_compaction_end",
				errorMessage: "summarizer failed",
				aborted: false,
				willRetry: false,
			});
			expect(handle.error).toBe("summarizer failed");
			expect(handle.attention.get("error")).toBe("summarizer failed");
			await vi.advanceTimersByTimeAsync(200);
			expect(snapshots.at(-1)).toMatchObject({
				type: "fleet_snapshot",
				runtimes: [
					expect.objectContaining({
						error: "summarizer failed",
						needsAttention: true,
						state: expect.objectContaining({ isCompacting: false }),
					}),
				],
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("coalesces an immediate provider failure and retry transition without a terminal fleet card", async () => {
		vi.useFakeTimers();
		try {
			const { pool, clients } = makePool();
			const handle = await pool.create("/tmp");
			const snapshots: unknown[] = [];
			pool.onFleetSnapshot((event) => snapshots.push(event));
			await vi.advanceTimersByTimeAsync(200);
			snapshots.length = 0;

			clients[0].emit({
				type: "message_end",
				message: { role: "assistant", stopReason: "error", errorMessage: "503" },
			});
			clients[0].emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, errorMessage: "503" });
			await vi.advanceTimersByTimeAsync(200);

			expect(snapshots).toEqual([
				{
					type: "fleet_snapshot",
					runtimes: [expect.objectContaining({ key: handle.key, needsAttention: false, error: undefined })],
				},
			]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("retains exhausted provider errors and clears them on a new turn", async () => {
		const { pool, clients } = makePool();
		const handle = await pool.create("/tmp");

		clients[0].emit({
			type: "message_end",
			message: { role: "assistant", stopReason: "error", errorMessage: "last 503" },
		});
		clients[0].emit({ type: "auto_retry_end", success: false, attempt: 3, finalError: "last 503" });
		expect(handle.error).toBe("last 503");
		expect(handle.attention.get("error")).toBe("last 503");

		clients[0].emit({ type: "agent_start" });
		expect(handle.error).toBeUndefined();
		expect(handle.attention.has("error")).toBe(false);
	});

	it("uses Unknown error when a provider failure omits text", async () => {
		const { pool, clients } = makePool();
		const handle = await pool.create("/tmp");

		clients[0].emit({
			type: "message_end",
			message: { role: "assistant", stopReason: "error", errorMessage: "  " },
		});

		expect(handle.error).toBe("Unknown error");
		expect(handle.attention.get("error")).toBe("Unknown error");
	});

	it("tracks background agents from lifecycle events", async () => {
		const { pool, clients } = makePool();
		const handle = await pool.create("/tmp");
		clients[0].emit({
			type: "background_agent_start",
			agentId: "bg1",
			agentType: "Explore",
			taskSummary: "look around",
			sessionDir: "/subagent-sessions/bg1",
		});
		expect(handle.backgroundAgents.get("bg1")?.status).toBe("running");
		expect(handle.backgroundAgents.get("bg1")?.sessionDir).toBe("/subagent-sessions/bg1");

		clients[0].emit({
			type: "subagent_arbitration",
			agentId: "bg1",
			status: "success",
			proposed: { agent: "Explore", model: "provider/frontier", thinking: "high" },
			final: { agent: "feature-dev", model: "provider/cheap", thinking: "low" },
			changed: ["agent", "model", "thinking"],
		});
		expect(handle.backgroundAgents.get("bg1")).toMatchObject({
			agentType: "feature-dev",
			arbitrations: [
				{
					status: "success",
					final: { agent: "feature-dev", model: "provider/cheap", thinking: "low" },
				},
			],
		});

		clients[0].emit({ type: "background_agent_end", agentId: "bg1", success: true, sessionFile: "/s/bg1.jsonl" });
		expect(handle.backgroundAgents.get("bg1")?.status).toBe("completed");
		expect(handle.backgroundAgents.get("bg1")?.sessionFile).toBe("/s/bg1.jsonl");
	});

	it("records a user-stopped background agent as cancelled, not failed", async () => {
		const { pool, clients } = makePool();
		const handle = await pool.create("/tmp");
		clients[0].emit({ type: "background_agent_start", agentId: "stopped", agentType: "Explore", taskSummary: "t" });
		clients[0].emit({ type: "background_agent_start", agentId: "crashed", agentType: "Explore", taskSummary: "t" });

		clients[0].emit({ type: "background_agent_end", agentId: "stopped", success: false, cancelled: true });
		clients[0].emit({ type: "background_agent_end", agentId: "crashed", success: false, cancelled: false });

		expect(handle.backgroundAgents.get("stopped")?.status).toBe("cancelled");
		expect(handle.backgroundAgents.get("crashed")?.status).toBe("failed");
	});

	it("projects failed arbitration records without replacing the requested identity", async () => {
		const { pool, clients } = makePool();
		const handle = await pool.create("/tmp");
		clients[0].emit({
			type: "background_agent_start",
			agentId: "failed-route",
			agentType: "Explore",
			taskSummary: "look around",
		});
		clients[0].emit({
			type: "subagent_arbitration",
			agentId: "failed-route",
			status: "failure",
			proposed: { agent: "Explore", model: "provider/frontier", thinking: "high" },
			final: null,
			changed: [],
			errorCode: "invalid_guide",
			errorMessage: "Routing guide coverage is stale.",
			rawResponse: "RAW ARBITER MODEL OUTPUT",
		});

		expect(handle.backgroundAgents.get("failed-route")).toMatchObject({
			agentType: "Explore",
			arbitrations: [
				{
					status: "failure",
					final: null,
					errorCode: "invalid_guide",
					errorMessage: "Routing guide coverage is stale.",
				},
			],
		});
		const info = await pool.describe(handle);
		expect(info.backgroundAgents.find((agent) => agent.agentId === "failed-route")).toMatchObject({
			agentType: "Explore",
			arbitrations: [{ status: "failure", final: null, errorCode: "invalid_guide" }],
		});
		expect(JSON.stringify(info.backgroundAgents)).not.toContain("RAW ARBITER MODEL OUTPUT");
	});

	it("caps completed background agents from lifecycle events while preserving running agents", async () => {
		vi.useFakeTimers();
		try {
			const { pool, clients } = makePool();
			const handle = await pool.create("/tmp");
			clients[0].emit({
				type: "background_agent_start",
				agentId: "running-oldest",
				agentType: "Explore",
				taskSummary: "still running",
			});

			for (let i = 0; i < MAX_COMPLETED_BACKGROUND_AGENTS + 5; i += 1) {
				vi.setSystemTime(new Date(Date.UTC(2026, 0, 1, 0, 0, i)));
				clients[0].emit({
					type: "background_agent_start",
					agentId: `done-${i}`,
					agentType: "Explore",
					taskSummary: `task ${i}`,
				});
				clients[0].emit({ type: "background_agent_end", agentId: `done-${i}`, success: true });
			}

			const completed = [...handle.backgroundAgents.values()].filter((agent) => agent.status !== "running");
			expect(handle.backgroundAgents.get("running-oldest")?.status).toBe("running");
			expect(completed.map((agent) => agent.agentId)).toEqual(
				Array.from({ length: MAX_COMPLETED_BACKGROUND_AGENTS }, (_, i) => `done-${i + 5}`),
			);

			const info = await pool.describe(handle);
			expect(info.backgroundAgents).toHaveLength(MAX_COMPLETED_BACKGROUND_AGENTS + 1);
			expect(info.backgroundAgents.some((agent) => agent.agentId === "running-oldest")).toBe(true);
			expect(
				info.backgroundAgents.filter((agent) => agent.status !== "running").map((agent) => agent.agentId),
			).toEqual(Array.from({ length: MAX_COMPLETED_BACKGROUND_AGENTS }, (_, i) => `done-${i + 5}`));
		} finally {
			vi.useRealTimers();
		}
	});

	it("describe() reports state, agents, and attention", async () => {
		const { pool, clients } = makePool();
		const handle = await pool.create("/tmp");
		clients[0].emit({ type: "extension_ui_request", id: "u1", method: "select" });
		const info = await pool.describe(handle);
		expect(info.key).toBe(handle.key);
		expect(info.cwd).toBe("/tmp");
		expect(info.needsAttention).toBe(true);
		expect(info.state.sessionId).toBe("s1");
		expect(info.stats).toEqual({ tokensTotal: 1545, cost: 0.42, subagentCost: 0.17 });
		expect(info.lastAssistantText).toBe("last assistant activity preview");
	});

	it("describe() truncates last assistant previews for fleet cards", async () => {
		const { pool, clients } = makePool();
		const handle = await pool.create("/tmp");
		vi.mocked(clients[0].getLastAssistantText).mockResolvedValue("x".repeat(250));

		const info = await pool.describe(handle);

		expect(info.lastAssistantText).toHaveLength(200);
	});

	it("create() seeds background agents from the RPC registry", async () => {
		const { pool, clients } = makePool();
		const handlePromise = pool.create("/tmp");
		const client = clients[0];
		vi.mocked(client.listBackgroundAgents).mockResolvedValue([
			{
				agentId: "rehydrated",
				agentType: "Explore",
				taskSummary: "from disk",
				startedAt: new Date().toISOString(),
				status: "completed",
			},
		] as any);
		const handle = await handlePromise;

		expect(handle.backgroundAgents.get("rehydrated")?.taskSummary).toBe("from disk");
	});

	it("create() caps seeded completed background agents while preserving running agents", async () => {
		const seeded = [
			{
				agentId: "seed-running",
				agentType: "Explore",
				taskSummary: "still running",
				startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString(),
				status: "running",
			},
			...Array.from({ length: MAX_COMPLETED_BACKGROUND_AGENTS + 3 }, (_, i) => ({
				agentId: `seed-done-${i}`,
				agentType: "Explore",
				taskSummary: `seeded ${i}`,
				startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i + 1)).toISOString(),
				status: "completed",
			})),
		];
		const pool = new RuntimePool({
			cliPath: "/fake/cli.js",
			clientFactory: () => {
				const client = makeFakeClient();
				vi.mocked(client.listBackgroundAgents).mockResolvedValue(seeded as any);
				return client;
			},
		});

		const handle = await pool.create("/tmp");
		const info = await pool.describe(handle);

		expect(handle.backgroundAgents.has("seed-running")).toBe(true);
		expect(info.backgroundAgents).toHaveLength(MAX_COMPLETED_BACKGROUND_AGENTS + 1);
		expect(info.backgroundAgents.filter((agent) => agent.status !== "running").map((agent) => agent.agentId)).toEqual(
			Array.from({ length: MAX_COMPLETED_BACKGROUND_AGENTS }, (_, i) => `seed-done-${i + 3}`),
		);
	});

	it("describe() reports runtime errors instead of throwing when state is unavailable", async () => {
		const logs: string[] = [];
		const pool = new RuntimePool({
			cliPath: "/fake/cli.js",
			logger: (line) => logs.push(line),
			clientFactory: () => {
				const client = makeFakeClient();
				vi.mocked(client.getState).mockRejectedValue(new Error("RPC process exited"));
				vi.mocked(client.getSessionStats).mockRejectedValue(new Error("dead"));
				vi.mocked(client.getLastAssistantText).mockRejectedValue(new Error("dead"));
				return client;
			},
		});
		const handle = await pool.create("/tmp");

		const info = await pool.describe(handle);

		expect(info.error).toContain("RPC process exited");
		expect(info.needsAttention).toBe(true);
		expect(info.state.isStreaming).toBe(false);
		expect(logs.join("\n")).toContain("state unavailable");
	});

	it("describe() persists terminal retry errors across fleet refreshes", async () => {
		const { pool, clients } = makePool();
		const handle = await pool.create("/tmp");
		clients[0].emit({ type: "auto_retry_end", success: false, finalError: "provider unavailable" });

		const info = await pool.describe(handle);

		expect(info.error).toBe("provider unavailable");
		expect(info.needsAttention).toBe(true);
	});

	it("describe() logs and omits stats when the stats call fails", async () => {
		const logs: string[] = [];
		const clients: Array<ReturnType<typeof makeFakeClient>> = [];
		const pool = new RuntimePool({
			cliPath: "/fake/cli.js",
			logger: (line) => logs.push(line),
			clientFactory: () => {
				const client = makeFakeClient();
				vi.mocked(client.getSessionStats).mockRejectedValue(new Error("stats unavailable"));
				clients.push(client);
				return client;
			},
		});
		const handle = await pool.create("/tmp");

		const info = await pool.describe(handle);

		expect(info.stats).toBeUndefined();
		expect(logs.join("\n")).toContain("stats unavailable");
	});

	it("describe() logs and omits last assistant text when that call fails", async () => {
		const logs: string[] = [];
		const pool = new RuntimePool({
			cliPath: "/fake/cli.js",
			logger: (line) => logs.push(line),
			clientFactory: () => {
				const client = makeFakeClient();
				vi.mocked(client.getLastAssistantText).mockRejectedValue(new Error("preview unavailable"));
				return client;
			},
		});
		const handle = await pool.create("/tmp");

		const info = await pool.describe(handle);

		expect(info.lastAssistantText).toBeUndefined();
		expect(logs.join("\n")).toContain("preview unavailable");
	});

	it("emits one follow-up snapshot when only context usage changes", async () => {
		vi.useFakeTimers();
		try {
			const clients: Array<ReturnType<typeof makeFakeClient>> = [];
			const pool = new RuntimePool({
				cliPath: "/fake/cli.js",
				fleetSnapshotDebounceMs: 200,
				clientFactory: () => {
					const client = makeFakeClient();
					clients.push(client);
					return client;
				},
			});
			const emittedRuntimes: ReturnType<RuntimePool["fleetSnapshot"]>[] = [];
			pool.onFleetSnapshot((event) => emittedRuntimes.push(event.runtimes));
			const handle = await pool.create("/tmp");
			const lastActivity = handle.lastActivity;
			const baselineContextUsage = { tokens: 1_000, contextWindow: 200_000, percent: 0.5 };
			const updatedContextUsage = { tokens: 2_000, contextWindow: 200_000, percent: 1 };
			const stats = (contextUsage: typeof baselineContextUsage) =>
				({ tokens: { total: 1545 }, cost: 0.42, contextUsage }) as any;
			vi.mocked(clients[0].getSessionStats).mockResolvedValue(stats(baselineContextUsage));

			// Establish the authoritative runtime and context-usage baseline, then
			// discard its coalesced registration/enrichment snapshot.
			await pool.describe(handle);
			await vi.advanceTimersByTimeAsync(200);
			expect(emittedRuntimes).toHaveLength(1);
			emittedRuntimes.length = 0;

			// getState remains unchanged; only stats contributes new fleet state.
			vi.mocked(clients[0].getSessionStats).mockResolvedValue(stats(updatedContextUsage));
			await pool.describe(handle);
			await vi.advanceTimersByTimeAsync(199);
			expect(emittedRuntimes).toEqual([]);
			await vi.advanceTimersByTimeAsync(1);

			expect(emittedRuntimes).toEqual([
				[
					expect.objectContaining({
						key: handle.key,
						state: expect.objectContaining({ contextUsage: updatedContextUsage }),
					}),
				],
			]);
			expect(handle.lastActivity).toBe(lastActivity);

			// Re-reading the same state and context usage must not emit again.
			await pool.describe(handle);
			await vi.advanceTimersByTimeAsync(200);
			expect(emittedRuntimes).toHaveLength(1);
			expect(handle.lastActivity).toBe(lastActivity);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		{ operation: "create", sessionPath: undefined },
		{ operation: "resume", sessionPath: "/sessions/resumed.jsonl" },
	])("follows a fallback $operation snapshot with delayed authoritative state", async ({ operation, sessionPath }) => {
		vi.useFakeTimers();
		try {
			const clients: Array<ReturnType<typeof makeFakeClient>> = [];
			const pool = new RuntimePool({
				cliPath: "/fake/cli.js",
				fleetSnapshotDebounceMs: 200,
				clientFactory: () => {
					const client = makeFakeClient();
					clients.push(client);
					return client;
				},
			});
			const emittedRuntimes: ReturnType<RuntimePool["fleetSnapshot"]>[] = [];
			pool.onFleetSnapshot((event) => emittedRuntimes.push(event.runtimes));
			const handle = await pool.create("/tmp", sessionPath);
			const lastActivity = handle.lastActivity;
			const delayedState = deferred<any>();
			const authoritativeState = {
				sessionId: `authoritative-${operation}`,
				sessionFile: `/sessions/authoritative-${operation}.jsonl`,
				sessionName: `Authoritative ${operation}`,
				tasks: [{ id: "seeded", title: "Seeded task", status: "in_progress" }],
				thinkingLevel: "high",
				isStreaming: true,
				isCompacting: false,
				steeringMode: "all",
				followUpMode: "one-at-a-time",
				autoCompactionEnabled: true,
				messageCount: 7,
				pendingMessageCount: 1,
			};
			vi.mocked(clients[0].getState)
				.mockReturnValueOnce(delayedState.promise)
				.mockResolvedValue(authoritativeState as any);

			const describePromise = pool.describe(handle);
			await vi.advanceTimersByTimeAsync(200);

			expect(emittedRuntimes).toHaveLength(1);
			expect(emittedRuntimes[0]).toEqual([
				expect.objectContaining({
					key: handle.key,
					state: expect.objectContaining({
						sessionId: handle.key,
						sessionFile: sessionPath,
						messageCount: 0,
					}),
				}),
			]);

			delayedState.resolve(authoritativeState);
			await describePromise;
			await vi.advanceTimersByTimeAsync(199);
			expect(emittedRuntimes).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(1);

			expect(emittedRuntimes).toHaveLength(2);
			expect(emittedRuntimes[1]).toEqual([
				expect.objectContaining({
					key: handle.key,
					state: expect.objectContaining(authoritativeState),
				}),
			]);
			expect(handle.lastActivity).toBe(lastActivity);

			// Re-reading an unchanged authoritative state must not create a
			// redundant snapshot or alter activity.
			await pool.describe(handle);
			await vi.advanceTimersByTimeAsync(200);
			expect(emittedRuntimes).toHaveLength(2);
			expect(handle.lastActivity).toBe(lastActivity);
		} finally {
			vi.useRealTimers();
		}
	});

	it("builds event-derived fleet snapshots synchronously without RPC calls", async () => {
		const { pool, clients } = makePool();
		const handle = await pool.create("/tmp", "/sessions/resumed.jsonl");
		expect(pool.fleetSnapshot()[0]?.state).toMatchObject({
			sessionId: handle.key,
			sessionFile: "/sessions/resumed.jsonl",
		});
		vi.mocked(clients[0].getState).mockResolvedValue({
			sessionId: "authoritative-id",
			sessionFile: "/sessions/authoritative.jsonl",
			sessionName: "baseline name",
			model: { provider: "test", id: "baseline", name: "Baseline" },
			scopedModels: [{ provider: "test", id: "baseline" }],
			tasks: [{ id: "old", title: "old task", status: "completed" }],
			thinkingLevel: "medium",
			isStreaming: false,
			isCompacting: false,
			steeringMode: "all",
			followUpMode: "one-at-a-time",
			autoCompactionEnabled: true,
			messageCount: 8,
			pendingMessageCount: 1,
			contextUsage: { tokens: 123, contextWindow: 200_000, percent: 1 },
		} as any);
		await pool.describe(handle);
		const calls = {
			state: vi.mocked(clients[0].getState).mock.calls.length,
			stats: vi.mocked(clients[0].getSessionStats).mock.calls.length,
			preview: vi.mocked(clients[0].getLastAssistantText).mock.calls.length,
		};

		clients[0].emit({ type: "agent_start", model: { provider: "test", id: "live" } });
		clients[0].emit({ type: "auto_compaction_start", reason: "threshold" });
		clients[0].emit({
			type: "tasks_update",
			tasks: [{ id: "live", title: "live task", status: "in_progress" }],
		});
		clients[0].emit({ type: "session_name_changed", name: "renamed" });
		clients[0].emit({ type: "message_start", message: { role: "user", content: "one" } });
		clients[0].emit({ type: "message_start", message: { role: "assistant", content: [] } });
		clients[0].emit({ type: "extension_ui_request", id: "ui", method: "confirm" });
		clients[0].emit({
			type: "background_agent_start",
			agentId: "bg",
			agentType: "Explore",
			taskSummary: "inspect",
		});

		const [snapshot] = pool.fleetSnapshot();
		expect(snapshot).toMatchObject({
			key: handle.key,
			cwd: "/tmp",
			needsAttention: true,
			state: {
				sessionId: "authoritative-id",
				sessionFile: "/sessions/authoritative.jsonl",
				sessionName: "renamed",
				model: { provider: "test", id: "live" },
				scopedModels: [{ provider: "test", id: "baseline" }],
				tasks: [{ id: "live", title: "live task", status: "in_progress" }],
				isStreaming: true,
				isCompacting: true,
				messageCount: 10,
				contextUsage: { tokens: 123, contextWindow: 200_000, percent: 1 },
			},
			backgroundAgents: [{ agentId: "bg", status: "running" }],
		});
		expect(snapshot).not.toHaveProperty("stats");
		expect(snapshot).not.toHaveProperty("lastAssistantText");
		expect(clients[0].getState).toHaveBeenCalledTimes(calls.state);
		expect(clients[0].getSessionStats).toHaveBeenCalledTimes(calls.stats);
		expect(clients[0].getLastAssistantText).toHaveBeenCalledTimes(calls.preview);
	});

	it("coalesces fleet snapshot emissions and preserves registration/removal ordering", async () => {
		vi.useFakeTimers();
		try {
			const clients: Array<ReturnType<typeof makeFakeClient>> = [];
			const pool = new RuntimePool({
				cliPath: "/fake/cli.js",
				fleetSnapshotDebounceMs: 200,
				clientFactory: () => {
					const client = makeFakeClient();
					clients.push(client);
					return client;
				},
			});
			const order: string[] = [];
			const emissions: number[] = [];
			pool.onEvent((_key, event) => {
				if (event.type === "runtime_removed") order.push("runtime_removed");
			});
			pool.onFleetSnapshot((event) => {
				order.push(`snapshot:${event.runtimes.length}`);
				emissions.push(event.runtimes.length);
			});

			const handle = await pool.create("/tmp");
			clients[0].emit({ type: "agent_start" });
			clients[0].emit({ type: "message_start", message: { role: "user", content: "one" } });
			await vi.advanceTimersByTimeAsync(100);
			clients[0].emit({ type: "tasks_update", tasks: [] });
			await vi.advanceTimersByTimeAsync(99);
			// High-frequency streaming deltas do not mutate fleet-card fields and
			// must not postpone the lifecycle snapshot indefinitely.
			clients[0].emit({
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", delta: "x" },
			});
			expect(emissions).toEqual([]);
			await vi.advanceTimersByTimeAsync(100);
			expect(emissions).toEqual([]);
			await vi.advanceTimersByTimeAsync(1);
			expect(emissions).toEqual([1]);

			order.length = 0;
			expect(await pool.stop(handle.key)).toBe(true);
			expect(order).toEqual(["runtime_removed"]);
			await vi.advanceTimersByTimeAsync(200);
			expect(order).toEqual(["runtime_removed", "snapshot:0"]);
			expect(emissions).toEqual([1, 0]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("cancels pending fleet snapshot emissions and listeners in stopAll", async () => {
		vi.useFakeTimers();
		try {
			const clients: Array<ReturnType<typeof makeFakeClient>> = [];
			const pool = new RuntimePool({
				cliPath: "/fake/cli.js",
				clientFactory: () => {
					const client = makeFakeClient();
					clients.push(client);
					return client;
				},
			});
			const listener = vi.fn();
			pool.onFleetSnapshot(listener);
			await pool.create("/tmp");

			await pool.stopAll();
			await vi.advanceTimersByTimeAsync(201);
			expect(listener).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("a throwing pool listener does not break event distribution", async () => {
		const { pool, clients } = makePool();
		await pool.create("/tmp");
		pool.onEvent(() => {
			throw new Error("subscriber bug");
		});
		const seen: unknown[] = [];
		pool.onEvent((_k, e) => seen.push(e));
		clients[0].emit({ type: "agent_start" });
		expect(seen).toHaveLength(1);
	});
});
