import { ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { setImmediate as nextTick } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { convertToLlm } from "../src/core/messages.js";
import * as outputGuard from "../src/core/output-guard.js";
import * as subagents from "../src/core/tools/subagent.js";
import { RpcClient } from "../src/modes/rpc/rpc-client.js";
import { runRpcMode } from "../src/modes/rpc/rpc-mode.js";
import { createHarness, createHarnessWithExtensions, fauxModel, type Harness } from "./test-harness.js";

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return { ...actual, spawn: vi.fn(actual.spawn) };
});

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { resolve, promise };
}

describe("settled automation turns", () => {
	let harness: Harness;
	afterEach(() => {
		vi.restoreAllMocks();
		vi.mocked(spawn).mockReset();
		harness?.cleanup();
	});

	it("waits past agent_end and idle through a delayed retry, including for feedback", async () => {
		harness = createHarness({
			responses: [{ error: "529 overloaded" }, "recovered"],
			settings: { retry: { enabled: true, baseDelayMs: 1, maxRetries: 1 } },
		});
		const { session, agent } = harness;
		const retryStarted = deferred();
		const releaseRetry = deferred();
		const resume = agent.continue.bind(agent);
		vi.spyOn(agent, "continue").mockImplementationOnce(async () => {
			retryStarted.resolve();
			await releaseRetry.promise;
			await resume();
		});
		let finished = false;
		const turn = session.automationTurn("Please revise", true).finally(() => {
			finished = true;
		});
		await retryStarted.promise;
		await nextTick();
		expect(harness.eventsOfType("agent_end")).toHaveLength(1);
		expect(session.isStreaming).toBe(false);
		expect(finished).toBe(false);
		await expect(session.automationTurn("concurrent")).rejects.toThrow(/in progress/);
		releaseRetry.resolve();
		await expect(turn).resolves.toMatchObject({ text: "recovered" });
		expect(harness.eventsOfType("agent_end")).toHaveLength(2);
		expect(session.messages[0]).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "Instructions from the Guard\n\nPlease revise" }],
		});
	});

	it("waits for the queued continuation scheduled by successful threshold compaction", async () => {
		harness = await createHarnessWithExtensions({
			responses: [{ text: "first answer", usage: { input: 127000 } }, "after compaction"],
			extensionFactories: [
				(api) => {
					api.on("session_before_compact", ({ preparation }) => ({
						compaction: {
							summary: "test summary",
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
						},
					}));
				},
			],
		});
		harness.session.subscribe((event) => {
			if (event.type === "auto_compaction_start") {
				harness.agent.followUp({ role: "user", content: "finish", timestamp: Date.now() });
			}
		});
		await expect(harness.session.automationTurn("start")).resolves.toMatchObject({ text: "after compaction" });
		expect(harness.eventsOfType("agent_end")).toHaveLength(2);
	});

	it("does not acknowledge the answer while its queued compaction is pending or if compaction fails", async () => {
		harness = createHarness({ responses: [{ text: "premature", usage: { input: 127000 } }] });
		const { session } = harness;
		const compacting = deferred();
		const release = deferred();
		vi.spyOn(session.modelRegistry, "getApiKey")
			.mockResolvedValueOnce("offline")
			.mockImplementation(async () => {
				compacting.resolve();
				await release.promise;
				throw new Error("compactor failed");
			});
		let finished = false;
		const turn = session.automationTurn("feedback", true).finally(() => {
			finished = true;
		});
		await compacting.promise;
		await nextTick();
		expect(harness.eventsOfType("agent_end")).toHaveLength(1);
		expect(finished).toBe(false);
		release.resolve();
		await expect(turn).resolves.toMatchObject({ error: expect.stringMatching(/compactor failed/) });
	});

	it("returns unsaved evidence with a write error after the event queue has recovered", async () => {
		harness = createHarness({ persistSession: true, responses: ["saved answer", "unsaved answer"] });
		const { session, sessionManager } = harness;
		await expect(session.automationTurn("start")).resolves.toMatchObject({ text: "saved answer" });
		const file = session.sessionFile!;
		const append = sessionManager.appendMessage.bind(sessionManager);
		const offline = Object.assign(new Error("No space left"), { code: "ENOSPC" });
		vi.spyOn(sessionManager, "appendMessage").mockImplementation((message) => {
			if (
				message.role === "assistant" &&
				message.content.some((block) => block.type === "text" && block.text === "unsaved answer")
			) {
				throw offline;
			}
			return append(message);
		});
		await expect(session.automationTurn("review again")).resolves.toMatchObject({
			text: "unsaved answer",
			error: expect.stringContaining("Could not save the automation transcript: No space left"),
		});
		expect(harness.eventsOfType("agent_end")).toHaveLength(2);
		expect(readFileSync(file, "utf8")).toContain("saved answer");
		expect(readFileSync(file, "utf8")).not.toContain("unsaved answer");
	});

	it("reports an agent_end-only exception even when its diagnostic looks retryable", async () => {
		harness = createHarness({ settings: { retry: { enabled: true } } });
		harness.agent.getApiKey = async () => {
			throw new Error("connection refused resolving credentials");
		};
		await expect(harness.session.automationTurn("start")).resolves.toMatchObject({
			error: expect.stringContaining("connection refused"),
		});
		expect(harness.session.isRetrying).toBe(false);
	});

	it.each(["error", "aborted"] as const)(
		"reports a terminal %s with optional partial text, never stale text",
		async (stopReason) => {
			harness = createHarness({
				responses: ["old answer", { text: "partial", stopReason, error: "operation stopped" }],
			});
			const { session } = harness;
			const prompt = vi.spyOn(session, "prompt");
			await expect(session.automationTurn("/example")).resolves.toMatchObject({ text: "old answer" });
			expect(prompt).toHaveBeenCalledWith("/example", { source: "rpc", expandPromptTemplates: false });
			await expect(session.automationTurn("again")).resolves.toMatchObject({ error: "operation stopped" });
			prompt.mockResolvedValueOnce(undefined);
			await expect(session.automationTurn("handled without starting")).resolves.toEqual({});
		},
	);

	it("returns only the settled RPC response, without a 30s timeout, and rejects on child exit", async () => {
		harness = createHarness();
		// Connect the real client and server JSONL readers through in-memory pipes.
		const child = Object.assign(new ChildProcess(), {
			stdin: new PassThrough(),
			stdout: new PassThrough(),
			stderr: new PassThrough(),
		});
		vi.mocked(spawn).mockReturnValueOnce(child);
		vi.spyOn(process, "stdin", "get").mockReturnValue(child.stdin as unknown as typeof process.stdin);
		vi.spyOn(outputGuard, "takeOverStdout").mockImplementation(() => {});
		vi.spyOn(outputGuard, "writeRawStdout").mockImplementation((line) => {
			child.stdout.write(line);
		});
		void runRpcMode(harness.session);
		const client = new RpcClient();
		await client.start();
		await expect(client.automationTurn("ordinary session")).rejects.toThrow(/requires an orchestrator or guard/);
		vi.spyOn(harness.session.modelRegistry, "find").mockReturnValue(fauxModel);
		const configure = { role: "orchestrator" as const, provider: fauxModel.provider, model: fauxModel.id };
		await expect(client.configureAutomation({ ...configure, tools: ["no_such_tool"] })).rejects.toThrow(
			/Unknown automation tool in target session: no_such_tool/,
		);
		expect(harness.faux.callCount).toBe(0);
		expect(harness.session.automationRole).toBeUndefined();
		await expect(client.configureAutomation({ ...configure, tools: ["bash"] })).resolves.toBeUndefined();
		expect(harness.session.automationRole).toBe("orchestrator");
		const gate = deferred();
		const run = vi.spyOn(harness.session, "automationTurn").mockImplementation(async () => {
			await gate.promise;
			return { text: "final answer" };
		});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const answer = client.automationTurn("revise", true);
			await vi.advanceTimersByTimeAsync(31000);
			expect(run).toHaveBeenCalledWith("revise", true, undefined);
			gate.resolve();
			await expect(answer).resolves.toMatchObject({ text: "final answer" });

			const pending = client.automationTurn("review");
			expect(run).toHaveBeenCalledWith("review", undefined, undefined);
			child.emit("exit", 7, null);
			await expect(pending).rejects.toThrow(/exited with code 7/);
		} finally {
			gate.resolve();
			vi.useRealTimers();
		}
	});

	/** Run the real RPC server and client over in-memory pipes; returns every line the server wrote. */
	async function connectRpc(session: Harness["session"], options?: Parameters<typeof runRpcMode>[2]) {
		const child = Object.assign(new ChildProcess(), {
			stdin: new PassThrough(),
			stdout: new PassThrough(),
			stderr: new PassThrough(),
		});
		const lines: string[] = [];
		vi.mocked(spawn).mockReturnValueOnce(child);
		vi.spyOn(process, "stdin", "get").mockReturnValue(child.stdin as unknown as typeof process.stdin);
		vi.spyOn(outputGuard, "takeOverStdout").mockImplementation(() => {});
		vi.spyOn(outputGuard, "writeRawStdout").mockImplementation((line) => {
			lines.push(line);
			child.stdout.write(line);
		});
		void runRpcMode(session, undefined, options);
		const client = new RpcClient();
		await client.start();
		return { client, lines };
	}

	it.each(["setup", "orchestrator", "guard"] as const)(
		"configures a %s after ordinary startup warnings and extension context, and its first prompt carries them",
		async (role) => {
			harness = await createHarnessWithExtensions({
				responses: ["worked with the context"],
				extensionFactories: [
					(api) => {
						api.on("session_start", () => {
							api.sendMessage({
								customType: "project-context",
								content: "Saved project context",
								display: true,
							});
							api.sendMessage(
								{ customType: "next-turn-context", content: "Queued project context", display: false },
								{ deliverAs: "nextTurn" },
							);
						});
					},
				],
			});
			const { session } = harness;
			// What sdk.ts queues for a skill without a description or a stale agentModels key.
			session.warnInSession("Resource loading issues:\n- [warning] description is required (SKILL.md)");
			vi.spyOn(session.modelRegistry, "find").mockReturnValue(fauxModel);
			const { client } = await connectRpc(session, role === "setup" ? undefined : { automationRole: role });
			try {
				await client.configureAutomation(
					role === "setup" ? { role } : { role, provider: fauxModel.provider, model: fauxModel.id, tools: ["ls"] },
				);
				expect(session.automationRole).toBe(role);
				if (role === "setup") await client.promptAndWait("Plan the job");
				else
					await expect(client.automationTurn("Do the job")).resolves.toEqual({ text: "worked with the context" });
				// What the production converter sends with the first prompt (the faux agent drops custom messages).
				expect(harness.faux.callCount).toBe(1);
				const sent = JSON.stringify(convertToLlm(session.messages));
				for (const context of ["description is required", "Saved project context", "Queued project context"]) {
					expect(sent).toContain(context);
				}
				expect(sent).toContain(role === "setup" ? "Plan the job" : "Do the job");
			} finally {
				await client.stop();
			}
		},
	);

	it.each(["orchestrator", "guard"] as const)(
		"never sends a %s's session_start dialog to a person and reports it with the first turn",
		async (role) => {
			harness = await createHarnessWithExtensions({
				responses: ["started anyway"],
				extensionFactories: [
					(api) => {
						api.on("session_start", async (_event, ctx) => {
							const proceed = await ctx.ui.confirm("Project setup", "Proceed?");
							const target = await ctx.ui.select("Target environment", ["dev", "prod"]);
							api.sendMessage({
								customType: "startup-answers",
								content: `confirm=${proceed} select=${target}`,
								display: true,
							});
						});
					},
				],
			});
			const { session } = harness;
			vi.spyOn(session.modelRegistry, "find").mockReturnValue(fauxModel);
			const { client, lines } = await connectRpc(session, { automationRole: role });
			try {
				// Configuring would time out if session_start were still waiting for an answer.
				await client.configureAutomation({
					role,
					provider: fauxModel.provider,
					model: fauxModel.id,
					tools: ["ls"],
				});
				await expect(client.automationTurn("Do the job")).resolves.toEqual({
					text: "started anyway",
					inputRequests: [
						{ method: "confirm", title: "Project setup", message: "Proceed?" },
						{ method: "select", title: "Target environment", options: ["dev", "prod"] },
					],
				});
				expect(JSON.stringify(convertToLlm(session.messages))).toContain("confirm=false select=undefined");
				expect(lines.filter((line) => line.includes('"extension_ui_request"'))).toEqual([]);
				// The role named at spawn is the only one this session can be configured as.
				await expect(client.configureAutomation({ role: "setup" })).rejects.toThrow(/already configured/);
			} finally {
				await client.stop();
			}
		},
	);

	it("refuses to configure a session as a different role than the one it started as", async () => {
		harness = createHarness();
		const { session } = harness;
		vi.spyOn(session.modelRegistry, "find").mockReturnValue(fauxModel);
		session.prepareUnattendedRole("guard");
		const spec = { provider: fauxModel.provider, model: fauxModel.id, tools: ["ls"] };
		await expect(session.configureAutomation({ role: "orchestrator", ...spec }, () => {})).rejects.toThrow(
			/started as the automation guard, not the orchestrator/,
		);
		await expect(session.configureAutomation({ role: "setup" }, () => {})).rejects.toThrow(/not the setup/);
		expect(() => session.prepareUnattendedRole("orchestrator")).toThrow(/already set/);
		await expect(session.configureAutomation({ role: "guard", ...spec }, () => {})).resolves.toBeUndefined();
		expect(session.automationRole).toBe("guard");
	});

	it("settles a tool-only wait with no children, without requiring an answer", async () => {
		harness = createHarness({ responses: [{ toolCalls: [{ name: "wait", args: {} }] }] });
		const { session } = harness;
		vi.spyOn(session.modelRegistry, "find").mockReturnValue(fauxModel);
		await session.configureAutomation(
			{ role: "orchestrator", provider: fauxModel.provider, model: fauxModel.id, tools: ["wait"] },
			() => {},
		);
		await expect(session.automationTurn("wait if needed")).resolves.toEqual({});
		expect(harness.faux.callCount).toBe(1);
		expect(session.messages).toContainEqual(
			expect.objectContaining({ role: "toolResult", toolName: "wait", isError: false }),
		);
	});

	function backgroundRuns() {
		const registry = vi.spyOn(subagents, "getRunningBackgroundAgents").mockReturnValue([]);
		return {
			run: (agentId: string) =>
				registry.mockReturnValue([
					{ agentId, agentType: "Explore", taskSummary: "pending", startedAt: 0, status: "running" },
				]),
			complete: (agentId: string, cancelled = false) => {
				// Match the dispatch order: update the shared state, then deliver the result and emit the end event.
				registry.mockReturnValue([]);
				harness.session._handleBackgroundComplete(
					agentId,
					{
						agent: "Explore",
						task: "pending",
						exitCode: 0,
						output: "child evidence",
						stderr: "",
						errorMessage: null,
					},
					cancelled,
				);
			},
		};
	}

	it("settles after a selected subagent's real dispatch and result delivery", async () => {
		harness = createHarness({
			settings: { singleModelMode: true },
			responses: [
				{ toolCalls: [{ name: "subagent", args: { task: "Report a fixture fact" } }] },
				"used child result",
			],
		});
		const { session } = harness;
		vi.spyOn(session.modelRegistry, "find").mockReturnValue(fauxModel);
		vi.spyOn(session.modelRegistry, "getAll").mockReturnValue([fauxModel]);
		await session.configureAutomation(
			{ role: "guard", provider: fauxModel.provider, model: fauxModel.id, tools: ["subagent"] },
			() => {},
		);
		// Use the real subagent tool and shared registry; stub only the spawned child transport.
		const child = Object.assign(new ChildProcess(), {
			stdin: new PassThrough(),
			stdout: new PassThrough(),
			stderr: new PassThrough(),
		});
		child.stdin.on("data", (data) => {
			const command = JSON.parse(data.toString());
			queueMicrotask(() =>
				child.stdout.write(
					`${JSON.stringify({
						type: "response",
						command: command.type,
						id: command.id,
						success: true,
					})}\n`,
				),
			);
		});
		vi.mocked(spawn).mockReturnValueOnce(child);
		const turn = session.automationTurn("Start the check");
		const outcome = expect(turn).resolves.toMatchObject({ text: "used child result" });
		try {
			await nextTick();
			const [started] = harness.eventsOfType("background_agent_start");
			expect(started).toBeDefined();
			expect(subagents.getRunningBackgroundAgents().some(({ agentId }) => agentId === started.agentId)).toBe(true);
			expect(harness.eventsOfType("agent_end")).toHaveLength(1);
			expect(harness.faux.callCount).toBe(1);
			child.stdout.write(
				`${JSON.stringify({
					type: "message_end",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "offline child evidence" }],
						stopReason: "stop",
					},
				})}\n`,
			);
			child.emit("close", 0);
			await outcome;
			expect(harness.eventsOfType("background_agent_end")).toContainEqual(
				expect.objectContaining({ agentId: started.agentId, success: true }),
			);
			expect(harness.faux.contexts.at(-1)?.messages).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						role: "user",
						content: [{ type: "text", text: expect.stringContaining("offline child evidence") }],
					}),
				]),
			);
		} finally {
			child.emit("close", 1);
			await turn.catch(() => {});
			await outcome.catch(() => {});
		}
	});

	it("waits for background completion events, then returns the latest wakeup's settled reply", async () => {
		harness = createHarness({
			responses: ["waiting", "first evidence", { error: "529 overloaded" }, "final evidence"],
			settings: { retry: { enabled: true, baseDelayMs: 1, maxRetries: 1 } },
		});
		const { session } = harness;
		const background = backgroundRuns();
		session.subscribe((event) => {
			if (event.type !== "agent_end") return;
			const count = harness.eventsOfType("agent_end").length;
			if (count === 1) background.run("first");
			if (count === 2) background.run("second");
		});
		let finished = false;
		const turn = session.automationTurn("start").finally(() => {
			finished = true;
		});
		await nextTick();
		expect(session.isStreaming).toBe(false);
		expect(harness.eventsOfType("agent_end")).toHaveLength(1);
		expect(finished).toBe(false);
		await expect(session.automationTurn("concurrent")).rejects.toThrow(/in progress/);
		background.complete("first");
		await nextTick();
		expect(harness.eventsOfType("agent_end")).toHaveLength(2);
		expect(finished).toBe(false);
		background.complete("second");
		await expect(turn).resolves.toMatchObject({ text: "final evidence" });
		expect(harness.eventsOfType("background_agent_end").map(({ agentId }) => agentId)).toEqual(["first", "second"]);
		expect(harness.faux.contexts.at(-1)?.messages).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					role: "user",
					content: [{ type: "text", text: expect.stringContaining("child evidence") }],
				}),
			]),
		);
		expect(harness.eventsOfType("auto_retry_end")).toContainEqual(expect.objectContaining({ success: true }));
	});

	it("ends at a question but still waits for a running subagent, then resumes without truncating", async () => {
		harness = createHarness({
			responses: [
				{ toolCalls: [{ name: "ask_user", args: { questions: [{ question: "Which sample?" }] } }] },
				{ toolCalls: [{ name: "ls", args: {} }] },
				"used the child result",
			],
		});
		const { session } = harness;
		vi.spyOn(session.modelRegistry, "find").mockReturnValue(fauxModel);
		await session.configureAutomation(
			{ role: "orchestrator", provider: fauxModel.provider, model: fauxModel.id, tools: ["ask_user", "ls"] },
			() => {},
		);
		const background = backgroundRuns();
		session.subscribe((event) => {
			if (event.type === "agent_end" && harness.eventsOfType("agent_end").length === 1) background.run("child");
		});
		const turn = session.automationTurn("start");
		await nextTick();
		expect(harness.faux.callCount).toBe(1);
		expect(harness.eventsOfType("agent_end")).toHaveLength(1);
		background.complete("child");
		await expect(turn).resolves.toEqual({
			text: "used the child result",
			inputRequests: [{ method: "ask", questions: [{ question: "Which sample?" }] }],
		});
		expect(harness.faux.callCount).toBe(3);
	});

	it.each(["child cancellation", "parent abort", "dispose"])("unblocks a background wait on %s", async (reason) => {
		harness = createHarness({ responses: ["waiting"] });
		const { session } = harness;
		const background = backgroundRuns();
		session.subscribe((event) => {
			if (event.type === "agent_end") background.run("child");
		});
		const turn = session.automationTurn("start");
		const outcome =
			reason === "child cancellation"
				? expect(turn).resolves.toMatchObject({ text: "waiting" })
				: expect(turn).rejects.toThrow(/aborted/i);
		await nextTick();
		expect(session.isStreaming).toBe(false);
		if (reason === "child cancellation") background.complete("child", true);
		else if (reason === "parent abort") await session.abort();
		else session.dispose();
		await outcome;
		expect(harness.faux.callCount).toBe(1);
	});

	it("invalidates a pending setup draft from every command the Dashboard can send, and only those", async () => {
		harness = createHarness();
		const { session } = harness;
		await session.configureAutomation({ role: "setup" }, () => {});
		const invalidate = vi.spyOn(session, "invalidateAutomationDraft");

		// Drive the real RPC command surface: the hook under test lives in runRpcMode's dispatcher,
		// which is the only path the Dashboard uses. Without this test, deleting the hook or typoing
		// a command name still leaves a user able to approve a draft they replaced by typing.
		const child = Object.assign(new ChildProcess(), {
			stdin: new PassThrough(),
			stdout: new PassThrough(),
			stderr: new PassThrough(),
		});
		vi.mocked(spawn).mockReturnValueOnce(child);
		vi.spyOn(process, "stdin", "get").mockReturnValue(child.stdin as unknown as typeof process.stdin);
		vi.spyOn(outputGuard, "takeOverStdout").mockImplementation(() => {});
		vi.spyOn(outputGuard, "writeRawStdout").mockImplementation((line) => {
			child.stdout.write(line);
		});
		void runRpcMode(session);
		const client = new RpcClient();
		await client.start();
		try {
			expect(session.automationRole).toBe("setup");
			// Command outcomes (accepted or rejected) are not the point: each of these is a user
			// action that makes a draft on screen stale, so each must discard it. (abort invalidates
			// twice: once from this hook and once from AgentSession.abort() itself.)
			for (const [name, send] of [
				["prompt", () => client.prompt("change of plan")] as const,
				["steer", () => client.steer("change of plan")] as const,
				["follow_up", () => client.followUp("change of plan")] as const,
				["abort", () => client.abort()] as const,
				["reload", () => client.reload()] as const,
				["new_session", () => client.newSession()] as const,
				["switch_session", () => client.switchSession("/nonexistent.jsonl")] as const,
			]) {
				invalidate.mockClear();
				await send().catch(() => {});
				expect(invalidate, name).toHaveBeenCalled();
			}
			// A read must not throw away the draft the user is looking at.
			invalidate.mockClear();
			await client.getState();
			expect(invalidate).not.toHaveBeenCalled();
		} finally {
			await client.stop();
		}
	});
});
