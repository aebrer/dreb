import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@dreb/agent-core";
import { type AssistantMessage, type AssistantMessageEvent, EventStream, findModel, type Message } from "@dreb/ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { log } from "../src/core/logger.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import * as outputGuard from "../src/core/output-guard.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";
import { runPrintMode } from "../src/modes/print-mode.js";
import { createTestResourceLoader } from "./utilities.js";

// Test hook for serialization tests: hold compact() in flight (hold/release)
// and fail the first N calls that pass the gate (failFirstN).
const compactGate = vi.hoisted(() => {
	let resolve: (() => void) | undefined;
	return {
		promise: null as Promise<void> | null,
		failFirstN: 0,
		calls: 0,
		inFlight: 0,
		maxConcurrent: 0,
		hold: () => {
			compactGate.promise = new Promise<void>((r) => {
				resolve = r;
			});
		},
		release: () => {
			resolve?.();
			resolve = undefined;
		},
	};
});

class MockAssistantStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	constructor() {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") return event.message;
				if (event.type === "error") return event.error;
				throw new Error("Unexpected event type");
			},
		);
	}
}

vi.mock("../src/core/compaction/index.js", () => ({
	calculateContextTokens: (usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		totalTokens?: number;
	}) => usage.totalTokens ?? usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
	collectEntriesForBranchSummary: () => ({ entries: [], commonAncestorId: null }),
	compact: async (preparation: { firstKeptEntryId: string }) => {
		compactGate.calls += 1;
		compactGate.inFlight += 1;
		compactGate.maxConcurrent = Math.max(compactGate.maxConcurrent, compactGate.inFlight);
		try {
			if (compactGate.promise) await compactGate.promise;
			if (compactGate.failFirstN > 0) {
				compactGate.failFirstN -= 1;
				throw new Error("summary failed");
			}
			return {
				summary: "compacted",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: 100,
				details: {},
			};
		} finally {
			compactGate.inFlight -= 1;
		}
	},
	estimateTokens: () => 1,
	estimateContextTokens: (
		messages: Array<{
			role: string;
			usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens?: number };
			stopReason?: string;
		}>,
	) => {
		// Walk backwards to find last non-error, non-aborted assistant with usage
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant" && msg.stopReason !== "error" && msg.stopReason !== "aborted" && msg.usage) {
				const tokens =
					msg.usage.totalTokens ?? msg.usage.input + msg.usage.output + msg.usage.cacheRead + msg.usage.cacheWrite;
				return { tokens, usageTokens: tokens, trailingTokens: 0, lastUsageIndex: i };
			}
		}
		return { tokens: 0, usageTokens: 0, trailingTokens: 0, lastUsageIndex: null };
	},
	generateBranchSummary: async () => {
		if (compactGate.promise) await compactGate.promise;
		return { summary: "branch summary", aborted: false, readFiles: [], modifiedFiles: [] };
	},
	prepareCompaction: (entries: Array<{ id: string }>) => ({ firstKeptEntryId: entries[0]?.id ?? "entry-1" }),
	shouldCompact: (
		contextTokens: number,
		contextWindow: number,
		settings: { enabled: boolean; reserveTokens: number },
	) => settings.enabled && contextTokens > contextWindow - settings.reserveTokens,
}));

/** Text of a message's text parts (for locating cancellation notices). */
function noticeText(message: object | undefined): string {
	const content = (message as { content?: unknown } | undefined)?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part: { type?: string; text?: string }) => (part.type === "text" ? (part.text ?? "") : ""))
		.join("");
}

describe("AgentSession auto-compaction queue resume", () => {
	let session: AgentSession;
	let sessionManager: SessionManager;
	let settingsManager: SettingsManager;
	let modelRegistry: ModelRegistry;
	let tempDir: string;

	function createAssistant(stopReason: AssistantMessage["stopReason"], errorMessage?: string): AssistantMessage {
		const model = session.model!;
		return {
			role: "assistant",
			content: [{ type: "text", text: stopReason === "error" ? "" : "done" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 110,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason,
			errorMessage,
			timestamp: Date.now(),
		};
	}

	function seedConversation(assistant: AssistantMessage): void {
		const user = {
			role: "user" as const,
			content: [{ type: "text" as const, text: "hello" }],
			timestamp: Date.now() - 1,
		};
		sessionManager.appendMessage(user);
		sessionManager.appendMessage(assistant);
		session.agent.replaceMessages([user, assistant]);
	}

	function captureRequestContexts(): string[][] {
		const requestContexts: string[][] = [];
		session.agent.streamFn = (_requestModel, context) => {
			requestContexts.push(context.messages.map((message) => noticeText(message)));
			const stream = new MockAssistantStream();
			const message = createAssistant("stop");
			queueMicrotask(() => {
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};
		return requestContexts;
	}

	function runAutoCompactionForTest(reason: "overflow" | "threshold", willRetry: boolean): Promise<void> {
		return (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction(reason, willRetry);
	}

	/** Reject every request for its size, as a gateway body-size limit does. Returns the request count. */
	function rejectEveryRequestForSize(): () => number {
		let callCount = 0;
		session.agent.streamFn = () => {
			callCount += 1;
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				const message = createAssistant("error", "413 Payload Too Large");
				stream.push({ type: "start", partial: message });
				stream.push({ type: "error", reason: "error", error: message });
			});
			return stream;
		};
		return () => callCount;
	}

	/**
	 * Answer each request with the next scripted response: an error message, or `{ answer }` for a
	 * successful reply with that text. Returns the request count.
	 */
	function respondInSequence(...responses: Array<string | { answer: string }>): () => number {
		let callCount = 0;
		session.agent.streamFn = () => {
			const response = responses[callCount] ?? { answer: "unexpected extra request" };
			callCount += 1;
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				if (typeof response === "string") {
					const message = createAssistant("error", response);
					stream.push({ type: "start", partial: message });
					stream.push({ type: "error", reason: "error", error: message });
				} else {
					const message = createAssistant("stop");
					message.content = [{ type: "text", text: response.answer }];
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: "stop", message });
				}
			});
			return stream;
		};
		return () => callCount;
	}

	/** A retryable error, then a size rejection of the retried request. */
	const RETRIED_THEN_REJECTED_FOR_SIZE = [
		[
			"Bedrock's token throttle",
			"Throttling error: Too many tokens, please wait before trying again.",
			"Input is too long.",
		],
		["a server error", "503 Service Unavailable", "413 Payload Too Large"],
	] as const;

	beforeEach(() => {
		tempDir = join(tmpdir(), `dreb-auto-compaction-queue-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
		vi.useFakeTimers();
		compactGate.promise = null;
		compactGate.failFirstN = 0;
		compactGate.calls = 0;
		compactGate.inFlight = 0;
		compactGate.maxConcurrent = 0;

		const model = findModel("anthropic", "sonnet")!;
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: "Test",
				tools: [],
			},
		});

		sessionManager = SessionManager.inMemory();
		settingsManager = SettingsManager.create(tempDir, tempDir);
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, tempDir);

		session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRegistry,
			resourceLoader: createTestResourceLoader(),
		});
	});

	afterEach(() => {
		session.dispose();
		vi.useRealTimers();
		vi.restoreAllMocks();
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true });
		}
	});

	it("should resume after threshold compaction when only agent-level queued messages exist", async () => {
		seedConversation(createAssistant("stop"));
		session.agent.followUp({
			role: "custom",
			customType: "test",
			content: [{ type: "text", text: "Queued custom" }],
			display: false,
			timestamp: Date.now(),
		});

		expect(session.pendingMessageCount).toBe(0);
		expect(session.agent.hasQueuedMessages()).toBe(true);

		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		await runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(100);

		expect(continueSpy).toHaveBeenCalledTimes(1);
	});

	it("should not continue after a completed assistant answer when enabled", async () => {
		settingsManager.setContinueAfterAutoCompaction(true);
		seedConversation(createAssistant("stop"));
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const warningSpy = vi.spyOn(session, "warnInSession");

		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		await runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(100);

		expect(continueSpy).not.toHaveBeenCalled();
		expect(warningSpy).not.toHaveBeenCalledWith(expect.stringContaining("failed to continue"));
	});

	it("should remove a threshold-path error and resume the interrupted turn", async () => {
		seedConversation(createAssistant("error", "Response truncated at token limit"));
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const warningSpy = vi.spyOn(session, "warnInSession");
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		await runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(100);

		expect(session.agent.state.messages.at(-1)?.role).toBe("user");
		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(warningSpy).not.toHaveBeenCalledWith(expect.stringContaining("Cannot continue from message role"));
	});

	it("should let an incoming prompt follow pre-prompt compaction without a competing continuation", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue();
		const warningSpy = vi.spyOn(session, "warnInSession");
		const events: Array<{ type: string; willRetry?: boolean }> = [];
		session.subscribe((event) => {
			if (event.type === "auto_compaction_end") {
				events.push({ type: event.type, willRetry: event.willRetry });
			}
		});

		await session.prompt("new work");
		await vi.advanceTimersByTimeAsync(100);

		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(continueSpy).not.toHaveBeenCalled();
		expect(warningSpy).not.toHaveBeenCalledWith(expect.stringContaining("failed to continue"));
		expect(events).toEqual([{ type: "auto_compaction_end", willRetry: true }]);
	});

	it("holds a direct session prompt until the compacted context is installed", async () => {
		const assistant = createAssistant("stop");
		assistant.usage.totalTokens = session.model!.contextWindow - 5_000;
		seedConversation(assistant);
		const requestContexts: Message[][] = [];
		let sessionContextAtRequest = "";
		session.agent.streamFn = (_requestModel, context) => {
			requestContexts.push(context.messages);
			sessionContextAtRequest = JSON.stringify(session.agent.state.messages);
			const stream = new MockAssistantStream();
			const message = createAssistant("stop");
			queueMicrotask(() => {
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};

		compactGate.hold();
		const checkCompaction = (
			session as unknown as {
				_checkCompaction: (message: AssistantMessage) => Promise<void>;
			}
		)._checkCompaction.bind(session);
		const compacting = checkCompaction(assistant);
		await vi.advanceTimersByTimeAsync(0);
		expect(compactGate.inFlight).toBe(1);

		const heldPrompt = session.prompt("held message");
		await vi.advanceTimersByTimeAsync(0);
		expect(requestContexts).toHaveLength(0);

		compactGate.release();
		await compacting;
		await vi.advanceTimersByTimeAsync(0);
		await heldPrompt;

		expect(requestContexts).toHaveLength(1);
		expect(sessionContextAtRequest).toContain("compacted");
		const request = JSON.stringify(requestContexts[0]);
		expect(request).toContain("held message");
		await vi.advanceTimersByTimeAsync(100);
	});

	it("keeps the original pre-prompt prompt ahead of later held input", async () => {
		const assistant = createAssistant("stop");
		assistant.usage.totalTokens = session.model!.contextWindow - 5_000;
		seedConversation(assistant);
		compactGate.hold();
		let finishFirstRun!: () => void;
		const firstRun = new Promise<void>((resolve) => {
			finishFirstRun = resolve;
		});
		const promptSpy = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
			session.agent.state.isStreaming = true;
			await firstRun;
			session.agent.state.isStreaming = false;
		});
		const steerSpy = vi.spyOn(session.agent, "steer").mockImplementation(() => {});

		const original = session.prompt("original prompt");
		await vi.advanceTimersByTimeAsync(0);
		expect(compactGate.inFlight).toBe(1);
		const later = session.prompt("later prompt");
		compactGate.release();
		for (let i = 0; i < 20 && steerSpy.mock.calls.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}

		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(steerSpy).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(promptSpy.mock.calls[0][0])).toContain("original prompt");
		expect(noticeText(steerSpy.mock.calls[0][0])).toBe("later prompt");
		expect(promptSpy.mock.invocationCallOrder[0]).toBeLessThan(steerSpy.mock.invocationCallOrder[0]);
		finishFirstRun();
		await Promise.all([original, later]);
		await vi.advanceTimersByTimeAsync(100);
	});

	it("does not duplicate input hooks when an earlier prompt is held", async () => {
		seedConversation(createAssistant("stop"));
		let releaseInput!: () => void;
		const inputGate = new Promise<void>((resolve) => {
			releaseInput = resolve;
		});
		const extensionRunner = {
			hasHandlers: vi.fn((event: string) => event === "input"),
			emitInput: vi.fn((_text: string, _images?: unknown, _source?: string) =>
				inputGate.then(() => ({ action: "continue" as const })),
			),
			emit: vi.fn().mockResolvedValue({}),
			emitBeforeAgentStart: vi.fn().mockResolvedValue({}),
			getCommand: vi.fn(),
			createCommandContext: vi.fn(),
			emitError: vi.fn(),
		};
		(session as unknown as { _extensionRunner: typeof extensionRunner })._extensionRunner = extensionRunner;
		compactGate.hold();
		let finishFirstRun!: () => void;
		const firstRun = new Promise<void>((resolve) => {
			finishFirstRun = resolve;
		});
		const promptSpy = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
			session.agent.state.isStreaming = true;
			await firstRun;
			session.agent.state.isStreaming = false;
		});
		const steerSpy = vi.spyOn(session.agent, "steer").mockImplementation(() => {});
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		const original = session.prompt("hook prompt");
		await vi.advanceTimersByTimeAsync(0);
		expect(extensionRunner.emitInput).toHaveBeenCalledTimes(1);
		const compacting = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		const later = session.prompt("later prompt");
		compactGate.release();
		await compacting;
		releaseInput();
		for (let i = 0; i < 20 && steerSpy.mock.calls.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}

		expect(extensionRunner.emitInput.mock.calls.filter(([text]) => text === "hook prompt")).toHaveLength(1);
		expect(extensionRunner.emitInput.mock.calls.filter(([text]) => text === "later prompt")).toHaveLength(1);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(promptSpy.mock.calls[0][0])).toContain("hook prompt");
		expect(noticeText(steerSpy.mock.calls[0][0])).toBe("later prompt");
		finishFirstRun();
		await Promise.all([original, later]);
		await vi.advanceTimersByTimeAsync(100);
	});

	it("reserves streaming-origin prompts before async input hooks", async () => {
		seedConversation(createAssistant("stop"));
		let releaseInput!: () => void;
		const input = new Promise<void>((resolve) => {
			releaseInput = resolve;
		});
		const extensionRunner = {
			hasHandlers: vi.fn((event: string) => event === "input"),
			emitInput: vi.fn((text: string) =>
				text === "hook prompt"
					? input.then(() => ({ action: "continue" as const }))
					: Promise.resolve({ action: "continue" as const }),
			),
			emit: vi.fn().mockResolvedValue({}),
			emitBeforeAgentStart: vi.fn().mockResolvedValue({}),
			getCommand: vi.fn(),
			createCommandContext: vi.fn(),
			emitError: vi.fn(),
		};
		(session as unknown as { _extensionRunner: typeof extensionRunner })._extensionRunner = extensionRunner;
		let finishFirstRun!: () => void;
		const firstRun = new Promise<void>((resolve) => {
			finishFirstRun = resolve;
		});
		const promptSpy = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
			session.agent.state.isStreaming = true;
			await firstRun;
			session.agent.state.isStreaming = false;
		});
		const steerSpy = vi.spyOn(session.agent, "steer").mockImplementation(() => {});
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		session.agent.state.isStreaming = true;
		const original = session.prompt("hook prompt", { streamingBehavior: "steer" });
		for (let i = 0; i < 20 && extensionRunner.emitInput.mock.calls.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		expect(extensionRunner.emitInput).toHaveBeenCalledWith("hook prompt", undefined, "interactive");

		session.agent.state.isStreaming = false;
		compactGate.hold();
		const compacting = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		const later = session.prompt("later prompt");
		compactGate.release();
		await compacting;
		releaseInput();
		for (let i = 0; i < 20 && steerSpy.mock.calls.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}

		expect(extensionRunner.emitInput.mock.calls.filter(([text]) => text === "hook prompt")).toHaveLength(1);
		expect(extensionRunner.emitInput.mock.calls.filter(([text]) => text === "later prompt")).toHaveLength(1);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(promptSpy.mock.calls[0][0])).toContain("hook prompt");
		expect(steerSpy).toHaveBeenCalledTimes(1);
		expect(noticeText(steerSpy.mock.calls[0][0])).toBe("later prompt");
		finishFirstRun();
		await Promise.all([original, later]);
		await vi.advanceTimersByTimeAsync(100);
	});

	it("reuses before_agent_start preparation when an earlier hook is held", async () => {
		seedConversation(createAssistant("stop"));
		let releaseHook!: () => void;
		const hook = new Promise<void>((resolve) => {
			releaseHook = resolve;
		});
		const extensionRunner = {
			hasHandlers: vi.fn(() => false),
			emit: vi.fn().mockResolvedValue({}),
			emitBeforeAgentStart: vi.fn((text: string) =>
				text === "hook prompt" ? hook.then(() => ({})) : Promise.resolve({}),
			),
			getCommand: vi.fn(),
			createCommandContext: vi.fn(),
			emitError: vi.fn(),
		};
		(session as unknown as { _extensionRunner: typeof extensionRunner })._extensionRunner = extensionRunner;
		compactGate.hold();
		let finishFirstRun!: () => void;
		const firstRun = new Promise<void>((resolve) => {
			finishFirstRun = resolve;
		});
		const promptSpy = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
			session.agent.state.isStreaming = true;
			await firstRun;
			session.agent.state.isStreaming = false;
		});
		const steerSpy = vi.spyOn(session.agent, "steer").mockImplementation(() => {});
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		(session as unknown as { _pendingNextTurnMessages: unknown[] })._pendingNextTurnMessages = [
			{
				role: "user",
				content: [{ type: "text", text: "next-turn context" }],
				timestamp: Date.now(),
			},
		];
		const original = session.prompt("hook prompt");
		for (let i = 0; i < 20 && extensionRunner.emitBeforeAgentStart.mock.calls.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		const compacting = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		const later = session.prompt("later prompt");
		releaseHook();
		await vi.advanceTimersByTimeAsync(0);
		expect(promptSpy).not.toHaveBeenCalled();
		compactGate.release();
		await compacting;
		for (let i = 0; i < 20 && steerSpy.mock.calls.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}

		expect(extensionRunner.emitBeforeAgentStart.mock.calls.filter(([text]) => text === "hook prompt")).toHaveLength(
			1,
		);
		// The first released prompt starts the run; the later raw prompt becomes steering.
		expect(extensionRunner.emitBeforeAgentStart.mock.calls.filter(([text]) => text === "later prompt")).toHaveLength(
			0,
		);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(promptSpy.mock.calls[0][0])).toContain("hook prompt");
		expect(JSON.stringify(promptSpy.mock.calls[0][0])).toContain("next-turn context");
		expect(noticeText(steerSpy.mock.calls[0][0])).toBe("later prompt");
		finishFirstRun();
		await Promise.all([original, later]);
		await vi.advanceTimersByTimeAsync(100);
	});

	it("releases held prompts in order with images and streaming options", async () => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);
		const compacting = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);

		let finishFirstRun!: () => void;
		const firstRun = new Promise<void>((resolve) => {
			finishFirstRun = resolve;
		});
		const promptSpy = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
			session.agent.state.isStreaming = true;
			await firstRun;
			session.agent.state.isStreaming = false;
		});
		const steerSpy = vi.spyOn(session.agent, "steer").mockImplementation(() => {});
		const followUpSpy = vi.spyOn(session.agent, "followUp").mockImplementation(() => {});
		const firstImage = { type: "image" as const, data: "FIRST-IMAGE", mimeType: "image/png" };
		const secondImage = { type: "image" as const, data: "SECOND-IMAGE", mimeType: "image/png" };

		const first = session.prompt("first held", { images: [firstImage], expandPromptTemplates: false });
		const second = session.prompt("second held", { images: [secondImage], streamingBehavior: "followUp" });
		const third = session.prompt("third held", { streamingBehavior: "steer" });
		await vi.advanceTimersByTimeAsync(0);
		expect(promptSpy).not.toHaveBeenCalled();

		compactGate.release();
		await compacting;
		for (let i = 0; i < 10 && followUpSpy.mock.calls.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		for (let i = 0; i < 10 && steerSpy.mock.calls.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}

		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(followUpSpy).toHaveBeenCalledTimes(1);
		expect(steerSpy).toHaveBeenCalledTimes(1);
		const firstMessages = promptSpy.mock.calls[0][0] as unknown as Message[];
		expect(firstMessages[0]).toMatchObject({
			role: "user",
			content: [
				{ type: "text", text: "first held" },
				{ type: "image", data: "FIRST-IMAGE", mimeType: "image/png" },
			],
		});
		expect(followUpSpy.mock.calls[0][0]).toMatchObject({
			role: "user",
			content: [
				{ type: "text", text: "second held" },
				{ type: "image", data: "SECOND-IMAGE", mimeType: "image/png" },
			],
		});
		expect(steerSpy.mock.calls[0][0]).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "third held" }],
		});
		expect(promptSpy.mock.invocationCallOrder[0]).toBeLessThan(followUpSpy.mock.invocationCallOrder[0]);
		expect(followUpSpy.mock.invocationCallOrder[0]).toBeLessThan(steerSpy.mock.invocationCallOrder[0]);

		finishFirstRun();
		await Promise.all([first, second, third]);
		await vi.advanceTimersByTimeAsync(100);
	});

	it("keeps interactive-style compaction input in the same ordered hold", async () => {
		seedConversation(createAssistant("stop"));
		let finishFirstRun!: () => void;
		const firstRun = new Promise<void>((resolve) => {
			finishFirstRun = resolve;
		});
		const promptSpy = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
			session.agent.state.isStreaming = true;
			await firstRun;
			session.agent.state.isStreaming = false;
		});
		const steerSpy = vi.spyOn(session.agent, "steer").mockImplementation(() => {});
		const followUpSpy = vi.spyOn(session.agent, "followUp").mockImplementation(() => {});
		const interactiveDeliveries: Promise<void>[] = [];
		session.subscribe((event) => {
			if (event.type !== "auto_compaction_end") return;
			interactiveDeliveries.push(session.prompt("interactive prompt"));
			interactiveDeliveries.push(
				(async () => {
					// The interactive flusher awaits each queue-only delivery before
					// handing off the next one.
					await session.steer("interactive steer");
					await session.followUp("interactive followUp");
				})(),
			);
		});

		compactGate.hold();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);
		const compacting = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		const direct = session.prompt("direct prompt");
		await vi.advanceTimersByTimeAsync(0);
		expect(promptSpy).not.toHaveBeenCalled();

		compactGate.release();
		await compacting;
		for (let i = 0; i < 10 && followUpSpy.mock.calls.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}

		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(steerSpy.mock.calls.map((call) => noticeText(call[0]))).toEqual([
			"interactive prompt",
			"interactive steer",
		]);
		expect(followUpSpy).toHaveBeenCalledTimes(1);
		expect(noticeText(followUpSpy.mock.calls[0][0])).toBe("interactive followUp");
		finishFirstRun();
		await Promise.all([direct, ...interactiveDeliveries]);
		await vi.advanceTimersByTimeAsync(100);
	});

	it("reserves real interactive input before later direct input", async () => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);
		const compacting = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		let finishFirstRun!: () => void;
		const firstRun = new Promise<void>((resolve) => {
			finishFirstRun = resolve;
		});
		const promptSpy = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
			session.agent.state.isStreaming = true;
			await firstRun;
			session.agent.state.isStreaming = false;
		});
		const steerSpy = vi.spyOn(session.agent, "steer").mockImplementation(() => {});
		const interactive = Object.create(InteractiveMode.prototype) as any;
		const editor = {
			text: "",
			addToHistory: vi.fn(),
			setText: vi.fn(function (this: { text: string }, text: string) {
				this.text = text;
			}),
			getText: vi.fn(function (this: { text: string }) {
				return this.text;
			}),
		};
		Object.assign(interactive, {
			session,
			editor,
			compactionQueuedMessages: [],
			updatePendingMessagesDisplay: vi.fn(),
			showError: vi.fn(),
			showStatus: vi.fn(),
		});

		interactive.queueCompactionMessage("interactive first", "steer");
		const direct = session.prompt("direct second");
		compactGate.release();
		await compacting;
		for (let i = 0; i < 20 && (steerSpy.mock.calls.length === 0 || promptSpy.mock.calls.length === 0); i++) {
			await vi.advanceTimersByTimeAsync(0);
		}

		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(promptSpy.mock.calls[0][0])).toContain("interactive first");
		expect(steerSpy).toHaveBeenCalledTimes(1);
		expect(noticeText(steerSpy.mock.calls[0][0])).toBe("direct second");
		expect(promptSpy.mock.invocationCallOrder[0]).toBeLessThan(steerSpy.mock.invocationCallOrder[0]);
		expect(interactive.compactionQueuedMessages).toEqual([]);
		finishFirstRun();
		await direct;
		await promptSpy.mock.results[0].value;
		await vi.advanceTimersByTimeAsync(0);
		expect(interactive.showError).not.toHaveBeenCalled();
	});

	it("re-holds an active drain when a subsequent compaction starts", async () => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		let releaseSecondInput!: () => void;
		const secondInput = new Promise<void>((resolve) => {
			releaseSecondInput = resolve;
		});
		const extensionRunner = {
			hasHandlers: vi.fn((event: string) => event === "input"),
			emitInput: vi.fn((text: string) =>
				text === "second held"
					? secondInput.then(() => ({ action: "continue" as const }))
					: Promise.resolve({ action: "continue" as const }),
			),
			emit: vi.fn().mockResolvedValue({}),
			emitBeforeAgentStart: vi.fn().mockResolvedValue({}),
			getCommand: vi.fn(),
			createCommandContext: vi.fn(),
			emitError: vi.fn(),
		};
		(session as unknown as { _extensionRunner: typeof extensionRunner })._extensionRunner = extensionRunner;
		const promptSpy = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
			session.agent.state.isStreaming = false;
		});
		const replaceSpy = vi.spyOn(session.agent, "replaceMessages");
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		const firstCompaction = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		const first = session.prompt("first held");
		const second = session.prompt("second held");
		await vi.advanceTimersByTimeAsync(0);
		expect(promptSpy).not.toHaveBeenCalled();

		compactGate.release();
		await firstCompaction;
		for (let i = 0; i < 20 && promptSpy.mock.calls.length < 1; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(extensionRunner.emitInput.mock.calls.filter(([text]) => text === "second held")).toHaveLength(1);

		// The first drain is still waiting for the second input hook. A new
		// compaction must invalidate it before that hook is allowed to resume.
		compactGate.hold();
		const secondCompaction = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		releaseSecondInput();
		await vi.advanceTimersByTimeAsync(0);
		expect(promptSpy).toHaveBeenCalledTimes(1);

		compactGate.release();
		await secondCompaction;
		for (let i = 0; i < 20 && promptSpy.mock.calls.length < 2; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		expect(promptSpy).toHaveBeenCalledTimes(2);
		expect(JSON.stringify(promptSpy.mock.calls[1][0])).toContain("second held");
		expect(replaceSpy.mock.invocationCallOrder.at(-1)).toBeLessThan(promptSpy.mock.invocationCallOrder[1]);
		await Promise.all([first, second]);
		await vi.advanceTimersByTimeAsync(100);
	});

	it("executes registered extension commands immediately while other input is held", async () => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);
		const compacting = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);

		const handler = vi.fn().mockResolvedValue(undefined);
		const extensionRunner = {
			getCommand: vi.fn((name: string) => (name === "status" ? { handler } : undefined)),
			createCommandContext: vi.fn(() => ({})),
			emitError: vi.fn(),
			emit: vi.fn().mockResolvedValue({ cancel: false }),
			hasHandlers: vi.fn(() => false),
		};
		(session as unknown as { _extensionRunner: typeof extensionRunner })._extensionRunner = extensionRunner;
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue();

		await session.prompt("/status now");

		expect(handler).toHaveBeenCalledWith("now", {});
		expect(promptSpy).not.toHaveBeenCalled();
		compactGate.release();
		await compacting;
		expect(promptSpy).not.toHaveBeenCalled();
	});

	it("rejects released prompt input when it cannot dispatch", async () => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);
		const compacting = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		const promptSpy = vi.spyOn(session.agent, "prompt").mockRejectedValue(new Error("prompt failed"));

		const heldPrompt = session.prompt("held prompt");
		const rejection = expect(heldPrompt).rejects.toThrow("prompt failed");
		compactGate.release();
		await compacting;
		await rejection;

		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect((session as unknown as { _compactionInputQueue: unknown[] })._compactionInputQueue).toEqual([]);
	});

	it("keeps queue-only held input queued and clearable when released into an idle agent", async () => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);
		const compacting = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue();

		const heldSteer = session.steer("held steer");
		const heldFollowUp = session.followUp("held followUp");
		expect(session.getSteeringMessages()).toEqual(["held steer"]);
		expect(session.getFollowUpMessages()).toEqual(["held followUp"]);
		expect(session.pendingMessageCount).toBe(2);

		compactGate.release();
		await compacting;
		await Promise.all([heldSteer, heldFollowUp]);

		expect(promptSpy).not.toHaveBeenCalled();
		expect(session.getSteeringMessages()).toEqual(["held steer"]);
		expect(session.getFollowUpMessages()).toEqual(["held followUp"]);
		const cleared = session.clearQueue();
		expect(cleared.steering).toEqual(["held steer"]);
		expect(cleared.followUp).toEqual(["held followUp"]);
		expect(session.pendingMessageCount).toBe(0);
	});

	it("keeps queue-only input ahead of a later raw prompt in the request context", async () => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);
		const compacting = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		const requestContexts: string[][] = [];
		session.agent.streamFn = (_requestModel, context) => {
			requestContexts.push(context.messages.map((message) => noticeText(message)));
			const stream = new MockAssistantStream();
			const message = createAssistant("stop");
			queueMicrotask(() => {
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};

		const heldSteer = session.steer("queue first");
		const later = session.prompt("later prompt");
		compactGate.release();
		await compacting;
		for (let i = 0; i < 20 && requestContexts.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}

		expect(requestContexts).toHaveLength(1);
		const request = requestContexts[0];
		expect(request.indexOf("queue first")).toBeLessThan(request.indexOf("later prompt"));
		await Promise.all([heldSteer, later]);
		await vi.advanceTimersByTimeAsync(100);
	});

	it("releases held input when the context was installed before a later hook fails", async () => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		const extensionRunner = {
			hasHandlers: vi.fn(() => false),
			emit: vi.fn().mockRejectedValue(new Error("post-compact hook failed")),
			emitBeforeAgentStart: vi.fn().mockResolvedValue({}),
			getCommand: vi.fn(),
			createCommandContext: vi.fn(),
			emitError: vi.fn(),
		};
		(session as unknown as { _extensionRunner: typeof extensionRunner })._extensionRunner = extensionRunner;
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue();
		const replaceSpy = vi.spyOn(session.agent, "replaceMessages");
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);
		const compacting = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		const heldPrompt = session.prompt("held message");

		compactGate.release();
		await compacting;
		await heldPrompt;

		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(replaceSpy).toHaveBeenCalled();
		expect(replaceSpy.mock.invocationCallOrder[0]).toBeLessThan(promptSpy.mock.invocationCallOrder[0]);
		const request = JSON.stringify(promptSpy.mock.calls[0][0]);
		expect(request).toContain("held message");
	});

	it("restores ordinary queue ordering after failed compaction", async () => {
		seedConversation(createAssistant("stop"));
		session.agent.steer({
			role: "user",
			content: [{ type: "text", text: "existing queue" }],
			timestamp: Date.now(),
		});
		compactGate.hold();
		compactGate.failFirstN = 1;
		const compacting = runAutoCompactionForTest("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		compactGate.release();
		await compacting;

		expect(session.agent.hasQueuedMessages()).toBe(true);
		expect(session.agent.hasOrderedQueuedMessages()).toBe(false);
	});

	it("returns held prompts through the error path when compaction fails", async () => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		compactGate.failFirstN = 1;
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue();
		let endEventRejection: Promise<void> | undefined;
		session.subscribe((event) => {
			if (event.type !== "auto_compaction_end" || !event.errorMessage) return;
			const endEventPrompt = session.prompt("end-event input");
			endEventRejection = expect(endEventPrompt).rejects.toThrow("Auto-compaction did not complete");
		});
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);
		const compacting = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		const heldPrompt = session.prompt("held message");
		const rejection = expect(heldPrompt).rejects.toThrow("Auto-compaction failed: summary failed");
		await vi.advanceTimersByTimeAsync(0);

		compactGate.release();
		await compacting;
		await rejection;
		await endEventRejection;
		expect(promptSpy).not.toHaveBeenCalled();
		expect((session as unknown as { _compactionInputQueue: unknown[] })._compactionInputQueue).toEqual([]);
	});

	it("returns held prompts when compaction is aborted", async () => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);
		const compacting = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		const heldPrompt = session.prompt("held message");
		const rejection = expect(heldPrompt).rejects.toThrow("Auto-compaction cancelled");
		await vi.advanceTimersByTimeAsync(0);

		session.abortCompaction();
		compactGate.release();
		await compacting;
		await rejection;
		expect((session as unknown as { _compactionInputQueue: unknown[] })._compactionInputQueue).toEqual([]);
	});

	it("emits one aborted end event when active compaction is cancelled", async () => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		const events: Array<{ type: string; aborted?: boolean; willRetry?: boolean }> = [];
		session.subscribe((event) => {
			if (event.type === "auto_compaction_start") events.push({ type: event.type });
			if (event.type === "auto_compaction_end") {
				events.push({ type: event.type, aborted: event.aborted, willRetry: event.willRetry });
			}
		});
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		const compacting = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		session.abortCompaction();
		compactGate.release();
		await compacting;

		expect(events).toEqual([
			{ type: "auto_compaction_start" },
			{ type: "auto_compaction_end", aborted: true, willRetry: false },
		]);
	});

	it("settles held input on abort without releasing it into the old context", async () => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);
		const compacting = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		const held = session.prompt("held message");
		const rejection = expect(held).rejects.toThrow("Session aborted");

		await session.abort();
		await rejection;
		expect((session as unknown as { _compactionInputQueue: unknown[] })._compactionInputQueue).toEqual([]);
		compactGate.release();
		await compacting;
		expect(promptSpy).not.toHaveBeenCalled();
		expect(JSON.stringify(session.messages)).not.toContain("held message");
	});

	it("rejects an undispatched input hook when abort cancels the hold", async () => {
		seedConversation(createAssistant("stop"));
		let releaseInput!: () => void;
		const inputGate = new Promise<void>((resolve) => {
			releaseInput = resolve;
		});
		const extensionRunner = {
			hasHandlers: vi.fn((event: string) => event === "input"),
			emit: vi.fn().mockResolvedValue({}),
			emitInput: vi.fn(() => inputGate.then(() => ({ action: "continue" as const }))),
			emitBeforeAgentStart: vi.fn().mockResolvedValue({}),
			getCommand: vi.fn(),
			createCommandContext: vi.fn(),
			emitError: vi.fn(),
		};
		(session as unknown as { _extensionRunner: typeof extensionRunner })._extensionRunner = extensionRunner;
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue();
		const steerSpy = vi.spyOn(session.agent, "steer").mockImplementation(() => {});
		compactGate.hold();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		const original = session.prompt("original hook");
		for (let i = 0; i < 20 && extensionRunner.emitInput.mock.calls.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		const compacting = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		const later = session.prompt("later held");
		const originalRejection = expect(original).rejects.toThrow("Session aborted");
		const laterRejection = expect(later).rejects.toThrow("Session aborted");

		await session.abort();
		await Promise.all([originalRejection, laterRejection]);
		releaseInput();
		compactGate.release();
		await compacting;
		await vi.advanceTimersByTimeAsync(100);
		expect(promptSpy).not.toHaveBeenCalled();
		expect(steerSpy).not.toHaveBeenCalled();
	});

	it("does not release held input into a newly created session", async () => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue();
		const previousSessionId = session.sessionId;
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);
		const compacting = runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		const held = session.prompt("held message");
		const rejection = expect(held).rejects.toThrow("Session aborted");

		await session.newSession();
		await rejection;
		compactGate.release();
		await compacting;
		expect(session.sessionId).not.toBe(previousSessionId);
		expect(promptSpy).not.toHaveBeenCalled();
		expect(JSON.stringify(session.messages)).not.toContain("held message");
	});

	it("silently skips a stale continuation and keeps recovery pending until the active run ends", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		const continueSpy = vi
			.spyOn(session.agent, "continue")
			.mockRejectedValue(new Error("Agent is already processing. Wait for completion before continuing."));
		const warningSpy = vi.spyOn(session, "warnInSession");
		const steerSpy = vi.spyOn(session.agent, "steer");
		const recovery = Promise.withResolvers<void>();
		let recoverySettled = false;
		void recovery.promise.then(() => {
			recoverySettled = true;
		});
		const internals = session as unknown as {
			_recoveryPromise: Promise<void>;
			_recoveryResolve: () => void;
			_resolveRecovery: () => void;
			_pendingNextTurnMessages: unknown[];
		};
		internals._recoveryPromise = recovery.promise;
		internals._recoveryResolve = recovery.resolve;
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		await runAutoCompaction("overflow", true);
		session.agent.state.isStreaming = true;
		await vi.advanceTimersByTimeAsync(100);
		await Promise.resolve();

		expect(continueSpy).not.toHaveBeenCalled();
		expect(warningSpy).not.toHaveBeenCalled();
		expect(steerSpy).not.toHaveBeenCalled();
		expect(session.agent.hasQueuedMessages()).toBe(false);
		expect(internals._pendingNextTurnMessages).toEqual([]);
		expect(session.messages.some((message) => JSON.stringify(message).includes("system_warning"))).toBe(false);
		expect(recoverySettled).toBe(false);

		session.agent.state.isStreaming = false;
		// The active run's agent_end processing is the settlement boundary.
		internals._resolveRecovery();
		await recovery.promise;
		await Promise.resolve();
		expect(recoverySettled).toBe(true);
	});

	it("settles recovery when a scheduled continuation is cancelled", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);
		await runAutoCompaction("overflow", true);

		const recovery = Promise.withResolvers<void>();
		const internals = session as unknown as {
			_recoveryPromise: Promise<void>;
			_recoveryResolve: () => void;
		};
		internals._recoveryPromise = recovery.promise;
		internals._recoveryResolve = recovery.resolve;
		let settled = false;
		void recovery.promise.then(() => {
			settled = true;
		});

		session.abortCompaction();
		await recovery.promise;
		await Promise.resolve();
		expect(settled).toBe(true);
		expect(internals._recoveryPromise).toBeUndefined();
		await vi.advanceTimersByTimeAsync(100);
		expect(continueSpy).not.toHaveBeenCalled();
	});

	it("does not start a continuation after a clear during queue handoff", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		compactGate.hold();
		const events: string[] = [];
		const continueSpy = vi.spyOn(session.agent, "continue").mockImplementation(async () => {
			events.push("continue");
		});
		const originalClear = session.clearQueue.bind(session);
		vi.spyOn(session, "clearQueue").mockImplementation(() => {
			events.push("clear");
			return originalClear();
		});
		const warningSpy = vi.spyOn(session, "warnInSession").mockImplementation(() => {});
		session.subscribe((event) => {
			if (event.type === "auto_compaction_end" && event.result) {
				queueMicrotask(() => session.clearQueue());
			}
		});

		const compacting = runAutoCompactionForTest("overflow", true);
		await vi.advanceTimersByTimeAsync(0);
		const heldSteer = session.steer("clear me");
		compactGate.release();
		await compacting;
		await heldSteer;
		await vi.advanceTimersByTimeAsync(100);
		await Promise.resolve();

		expect(events).toEqual(["continue", "clear"]);
		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(warningSpy).not.toHaveBeenCalled();
	});

	it("keeps overflow recovery when an empty queue is cleared", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		await runAutoCompactionForTest("overflow", true);
		const internals = session as unknown as {
			_recoveryPromise: Promise<void>;
			_recoveryResolve: () => void;
			_resolveRecovery: () => void;
		};
		const recovery = Promise.withResolvers<void>();
		internals._recoveryPromise = recovery.promise;
		internals._recoveryResolve = recovery.resolve;
		let recoverySettled = false;
		void recovery.promise.then(() => {
			recoverySettled = true;
		});

		const cleared = session.clearQueue();
		expect(cleared.steering).toEqual([]);
		expect(cleared.followUp).toEqual([]);
		await vi.advanceTimersByTimeAsync(100);
		await Promise.resolve();

		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(recoverySettled).toBe(false);
		internals._resolveRecovery();
		await recovery.promise;
	});

	it("waits for a released run's agent_end before settling the original recovery", async () => {
		compactGate.hold();
		let callCount = 0;
		let secondStarted = false;
		let markSecondStarted!: () => void;
		let finishSecondRun!: () => void;
		const started = new Promise<void>((resolve) => {
			markSecondStarted = resolve;
		});
		const finished = new Promise<void>((resolve) => {
			finishSecondRun = resolve;
		});
		session.agent.streamFn = () => {
			callCount += 1;
			const stream = new MockAssistantStream();
			if (callCount === 1) {
				queueMicrotask(() => {
					const message = createAssistant("error", "413 Payload Too Large");
					stream.push({ type: "start", partial: message });
					stream.push({ type: "error", reason: "error", error: message });
				});
			} else {
				const message = createAssistant("stop");
				message.content = [{ type: "text", text: "held answer" }];
				queueMicrotask(() => {
					stream.push({ type: "start", partial: message });
					secondStarted = true;
					markSecondStarted();
				});
				void finished.then(() => {
					stream.push({ type: "done", reason: "stop", message });
				});
			}
			return stream;
		};
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		let originalSettled = false;
		const prompted = session.prompt("original prompt").then(() => {
			originalSettled = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(compactGate.inFlight).toBe(1);

		const heldPrompt = session.prompt("held message");
		compactGate.release();
		for (let i = 0; i < 10 && !secondStarted; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		await started;
		await vi.advanceTimersByTimeAsync(100);

		expect(continueSpy).not.toHaveBeenCalled();
		expect(originalSettled).toBe(false);
		finishSecondRun();
		await heldPrompt;
		await prompted;
		expect(originalSettled).toBe(true);
		expect(session.agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "stop",
		});
	});

	it("keeps recovery and held callers pending when abort follows replacement run start", async () => {
		compactGate.hold();
		let callCount = 0;
		let secondStarted = false;
		let markSecondStarted!: () => void;
		let finishSecondRun!: () => void;
		const started = new Promise<void>((resolve) => {
			markSecondStarted = resolve;
		});
		const finished = new Promise<void>((resolve) => {
			finishSecondRun = resolve;
		});
		session.agent.streamFn = () => {
			callCount += 1;
			const stream = new MockAssistantStream();
			if (callCount === 1) {
				queueMicrotask(() => {
					const message = createAssistant("error", "413 Payload Too Large");
					stream.push({ type: "start", partial: message });
					stream.push({ type: "error", reason: "error", error: message });
				});
			} else {
				const message = createAssistant("stop");
				message.content = [{ type: "text", text: "held answer" }];
				queueMicrotask(() => {
					stream.push({ type: "start", partial: message });
					secondStarted = true;
					markSecondStarted();
				});
				void finished.then(() => {
					stream.push({ type: "done", reason: "stop", message });
				});
			}
			return stream;
		};
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		let originalSettled = false;
		const prompted = session.prompt("original prompt").then(() => {
			originalSettled = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(compactGate.inFlight).toBe(1);

		let heldSettled = false;
		const heldPrompt = session.prompt("held message").then(() => {
			heldSettled = true;
		});
		compactGate.release();
		for (let i = 0; i < 10 && !secondStarted; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		await started;
		expect(session.agent.state.isStreaming).toBe(true);

		session.abortCompaction();
		await vi.advanceTimersByTimeAsync(0);
		expect(originalSettled).toBe(false);
		expect(heldSettled).toBe(false);
		await vi.advanceTimersByTimeAsync(100);
		expect(continueSpy).not.toHaveBeenCalled();

		finishSecondRun();
		await Promise.all([heldPrompt, prompted]);
		expect(originalSettled).toBe(true);
		expect(heldSettled).toBe(true);
		expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it("does not schedule continuation when an end listener cancels compaction", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const warningSpy = vi.spyOn(session, "warnInSession").mockImplementation(() => {});
		const endEvents: Array<{ aborted: boolean; hasResult: boolean }> = [];
		session.subscribe((event) => {
			if (event.type !== "auto_compaction_end") return;
			endEvents.push({ aborted: event.aborted, hasResult: event.result !== undefined });
			if (event.result) session.abortCompaction();
		});
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		await runAutoCompaction("overflow", true);
		await vi.advanceTimersByTimeAsync(100);

		expect(endEvents).toEqual([{ aborted: false, hasResult: true }]);
		expect(continueSpy).not.toHaveBeenCalled();
		expect(warningSpy).not.toHaveBeenCalled();
	});

	it("does not run a stale continuation after a held prompt finishes", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		compactGate.hold();
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const warningSpy = vi.spyOn(session, "warnInSession").mockImplementation(() => {});
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		const compacting = runAutoCompaction("overflow", true);
		await vi.advanceTimersByTimeAsync(0);
		const heldPrompt = session.prompt("held message");
		await vi.advanceTimersByTimeAsync(0);
		compactGate.release();
		await compacting;
		await heldPrompt;
		await vi.advanceTimersByTimeAsync(100);

		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(continueSpy).not.toHaveBeenCalled();
		expect(warningSpy).not.toHaveBeenCalled();
	});

	it("waits for held input preparation before deciding whether to continue", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		compactGate.hold();
		let releaseHook!: () => void;
		const hook = new Promise<void>((resolve) => {
			releaseHook = resolve;
		});
		const extensionRunner = {
			hasHandlers: vi.fn(() => false),
			emit: vi.fn().mockResolvedValue({}),
			emitBeforeAgentStart: vi.fn(() => hook),
			getCommand: vi.fn(),
			createCommandContext: vi.fn(),
			emitError: vi.fn(),
		};
		(session as unknown as { _extensionRunner: typeof extensionRunner })._extensionRunner = extensionRunner;
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const warningSpy = vi.spyOn(session, "warnInSession").mockImplementation(() => {});
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		const compacting = runAutoCompaction("overflow", true);
		await vi.advanceTimersByTimeAsync(0);
		const heldPrompt = session.prompt("held message");
		await vi.advanceTimersByTimeAsync(0);
		compactGate.release();
		await compacting;
		await vi.advanceTimersByTimeAsync(100);

		expect(continueSpy).not.toHaveBeenCalled();
		releaseHook();
		await heldPrompt;
		await vi.advanceTimersByTimeAsync(100);
		expect(extensionRunner.emitBeforeAgentStart).toHaveBeenCalledTimes(1);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(continueSpy).not.toHaveBeenCalled();
		expect(warningSpy).not.toHaveBeenCalled();
	});

	it("waits for post-release prompt preparation before continuing", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		compactGate.hold();
		let releaseInput!: () => void;
		const input = new Promise<void>((resolve) => {
			releaseInput = resolve;
		});
		const extensionRunner = {
			hasHandlers: vi.fn((event: string) => event === "input"),
			emitInput: vi.fn(() => input.then(() => ({ action: "continue" as const }))),
			emit: vi.fn().mockResolvedValue({}),
			emitBeforeAgentStart: vi.fn().mockResolvedValue({}),
			getCommand: vi.fn(),
			createCommandContext: vi.fn(),
			emitError: vi.fn(),
		};
		(session as unknown as { _extensionRunner: typeof extensionRunner })._extensionRunner = extensionRunner;
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const warningSpy = vi.spyOn(session, "warnInSession").mockImplementation(() => {});
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		const compacting = runAutoCompaction("overflow", true);
		await vi.advanceTimersByTimeAsync(0);
		compactGate.release();
		await compacting;

		const prompted = session.prompt("post-release prompt");
		await vi.advanceTimersByTimeAsync(0);
		expect(extensionRunner.emitInput).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(100);
		expect(continueSpy).not.toHaveBeenCalled();

		releaseInput();
		await prompted;
		await vi.advanceTimersByTimeAsync(100);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(continueSpy).not.toHaveBeenCalled();
		expect(warningSpy).not.toHaveBeenCalled();
	});

	it("cleans up held input when a compaction-start listener throws", async () => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		let heldPrompt: Promise<void> | undefined;
		session.subscribe((event) => {
			if (event.type !== "auto_compaction_start") return;
			heldPrompt = session.prompt("held message");
			throw new Error("start listener failed");
		});
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		const compacting = runAutoCompaction("threshold", false);
		const heldRejection = expect(heldPrompt!).rejects.toThrow("Auto-compaction failed: start listener failed");
		await compacting;
		await heldRejection;
		compactGate.release();

		expect(promptSpy).not.toHaveBeenCalled();
		expect((session as unknown as { _compactionInputHoldActive: boolean })._compactionInputHoldActive).toBe(false);
		expect((session as unknown as { _compactionInputQueue: unknown[] })._compactionInputQueue).toEqual([]);

		await session.prompt("after failure");
		expect(promptSpy).toHaveBeenCalledTimes(1);
	});

	it("should preserve overflow cleanup and continuation when unconditional continuation is disabled", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		await runAutoCompaction("overflow", true);
		await vi.advanceTimersByTimeAsync(100);

		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(session.agent.state.messages.at(-1)?.role).toBe("user");
	});

	it("should continue overflow recovery from a retained custom-message tail", async () => {
		const user = {
			role: "user" as const,
			content: [{ type: "text" as const, text: "hello" }],
			timestamp: Date.now() - 2,
		};
		const custom = {
			role: "custom" as const,
			customType: "test",
			content: [{ type: "text" as const, text: "custom context" }],
			display: false,
			timestamp: Date.now() - 1,
		};
		const error = createAssistant("error", "prompt is too long");
		sessionManager.appendMessage(user);
		sessionManager.appendCustomMessageEntry("test", "custom context", false);
		sessionManager.appendMessage(error);
		session.agent.replaceMessages([user, custom, error]);
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		await runAutoCompaction("overflow", true);
		await vi.advanceTimersByTimeAsync(100);

		expect(session.agent.state.messages.at(-1)?.role).toBe("custom");
		expect(continueSpy).toHaveBeenCalledTimes(1);
	});

	it("should continue exactly once after overflow auto-compaction when enabled", async () => {
		settingsManager.setContinueAfterAutoCompaction(true);
		seedConversation(createAssistant("error", "prompt is too long"));
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		await runAutoCompaction("overflow", true);
		await vi.advanceTimersByTimeAsync(100);

		expect(continueSpy).toHaveBeenCalledTimes(1);
	});

	it("should preserve empty threshold behavior when unconditional continuation is disabled", async () => {
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		await runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(100);

		expect(continueSpy).not.toHaveBeenCalled();
	});

	it("should not continue after unsuccessful auto-compaction when enabled", async () => {
		settingsManager.setContinueAfterAutoCompaction(true);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue(undefined);
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		await runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(100);

		expect(continueSpy).not.toHaveBeenCalled();
	});

	it("should not continue after cancelled auto-compaction when enabled", async () => {
		settingsManager.setContinueAfterAutoCompaction(true);
		const extensionRunner = {
			hasHandlers: vi.fn((event: string) => event === "session_before_compact"),
			emit: vi.fn().mockResolvedValue({ cancel: true }),
		};
		(session as unknown as { _extensionRunner: typeof extensionRunner })._extensionRunner = extensionRunner;
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		await runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(100);

		expect(continueSpy).not.toHaveBeenCalled();
	});

	it("holds a cancellation notice that arrives during manual compaction until the compacted context is in place", async () => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		const compacting = session.compact();
		for (let i = 0; i < 10 && compactGate.inFlight === 0; i++) await vi.advanceTimersByTimeAsync(0);
		expect(compactGate.inFlight).toBe(1);
		expect(session.isCompacting).toBe(true);

		const isNotice = (message: object | undefined) => noticeText(message).includes("bg-during-compaction");
		(
			session as unknown as {
				_handleBackgroundComplete: (agentId: string, result: Record<string, unknown>, cancelled: boolean) => void;
			}
		)._handleBackgroundComplete(
			"bg-during-compaction",
			{ agent: "worker", task: "task", exitCode: 0, output: "partial", stderr: "", errorMessage: null },
			true,
		);
		// Not idle: appending now would land before the compaction entry and be discarded from context.
		expect(session.agent.state.messages.some(isNotice)).toBe(false);
		expect(sessionManager.getEntries().some((entry) => entry.type === "message" && isNotice(entry.message))).toBe(
			false,
		);

		compactGate.release();
		await compacting;

		const entries = sessionManager.getEntries();
		const compactionIndex = entries.findIndex((entry) => entry.type === "compaction");
		const noticeIndex = entries.findIndex((entry) => entry.type === "message" && isNotice(entry.message));
		expect(compactionIndex).toBeGreaterThan(-1);
		expect(noticeIndex).toBeGreaterThan(compactionIndex);
		expect(isNotice(session.agent.state.messages.at(-1))).toBe(true);
	});

	it("holds a cancellation notice that arrives during a branch summary until navigation finishes", async () => {
		seedConversation(createAssistant("stop"));
		const userEntry = sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "user");
		expect(userEntry).toBeDefined();
		compactGate.hold();
		const navigating = session.navigateTree(userEntry!.id, { summarize: true });
		for (let i = 0; i < 10 && !session.isCompacting; i++) await vi.advanceTimersByTimeAsync(0);
		expect(session.isCompacting).toBe(true);

		const isNotice = (message: object | undefined) => noticeText(message).includes("bg-during-tree");
		(
			session as unknown as {
				_handleBackgroundComplete: (agentId: string, result: Record<string, unknown>, cancelled: boolean) => void;
			}
		)._handleBackgroundComplete(
			"bg-during-tree",
			{ agent: "worker", task: "task", exitCode: 0, output: "partial", stderr: "", errorMessage: null },
			true,
		);
		expect(session.agent.state.messages.some(isNotice)).toBe(false);

		compactGate.release();
		await navigating;

		// Delivered on the navigated-to branch, after the branch summary.
		expect(isNotice(session.agent.state.messages.at(-1))).toBe(true);
		const branch = sessionManager.getBranch();
		const last = branch.at(-1);
		expect(last?.type === "message" && isNotice(last.message)).toBe(true);
	});

	it("should not continue after manual compaction when enabled", async () => {
		settingsManager.setContinueAfterAutoCompaction(true);
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		await session.compact();
		await vi.advanceTimersByTimeAsync(100);

		expect(continueSpy).not.toHaveBeenCalled();
	});

	it("should route context-filled length exhaustion through overflow recovery", async () => {
		const model = session.model!;
		const message = createAssistant(
			"error",
			"Response truncated at the configured output token limit after 3 attempts",
		);
		message.usage.totalTokens = model.contextWindow;
		seedConversation(message);
		const runAutoCompactionSpy = vi
			.spyOn(
				session as unknown as {
					_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
				},
				"_runAutoCompaction",
			)
			.mockResolvedValue();
		const checkCompaction = (
			session as unknown as {
				_checkCompaction: (assistantMessage: AssistantMessage, skipAbortedCheck?: boolean) => Promise<void>;
			}
		)._checkCompaction.bind(session);

		await checkCompaction(message);

		expect(runAutoCompactionSpy).toHaveBeenCalledWith("overflow", true, false);
		expect(session.agent.state.messages.at(-1)?.role).toBe("user");
	});

	it("should recover after exhausted retries when the configured output could not fit", async () => {
		const model = session.model!;
		const message = createAssistant(
			"error",
			"Response truncated at the configured output token limit after 3 attempts",
		);
		message.usage.input = model.contextWindow - model.maxTokens + 1;
		message.usage.output = 1;
		message.usage.totalTokens = message.usage.input + message.usage.output;
		seedConversation(message);
		const runAutoCompactionSpy = vi
			.spyOn(
				session as unknown as {
					_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
				},
				"_runAutoCompaction",
			)
			.mockResolvedValue();
		const checkCompaction = (
			session as unknown as {
				_checkCompaction: (assistantMessage: AssistantMessage, skipAbortedCheck?: boolean) => Promise<void>;
			}
		)._checkCompaction.bind(session);

		await checkCompaction(message);

		expect(runAutoCompactionSpy).toHaveBeenCalledWith("overflow", true, false);
	});

	it("should run one full fixed-budget compact-and-retry recovery without looping", async () => {
		const model = session.model!;
		const requestedMaxTokens: Array<number | undefined> = [];
		let callCount = 0;
		session.agent.streamFn = (_requestModel, _context, options) => {
			callCount += 1;
			requestedMaxTokens.push(options?.maxTokens);
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				const message = createAssistant("length");
				message.content = [{ type: "text", text: `truncated attempt ${callCount}` }];
				message.usage.input = model.contextWindow - model.maxTokens + 1;
				message.usage.output = model.maxTokens;
				message.usage.totalTokens = message.usage.input + message.usage.output;
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: "length", message });
			});
			return stream;
		};

		// prompt() waits for the compacted retry, which starts on a timer.
		const prompted = session.prompt("write a response that fills the output budget");
		await vi.advanceTimersByTimeAsync(100);
		await prompted;

		expect(callCount).toBe(6);
		expect(requestedMaxTokens).toEqual(Array(6).fill(model.maxTokens));
		expect(compactGate.calls).toBe(1);
		const finalMessage = session.agent.state.messages.at(-1);
		expect(finalMessage).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorMessage: "Response truncated at the configured output token limit after 3 attempts",
		});
	});

	it.each([
		[
			"a LiteLLM proxy rejecting a Bedrock request",
			String.raw`400 {"err_msg":"litellm.ContextWindowExceededError: litellm.BadRequestError: BedrockException: Context Window Error - {\"message\":\"Input is too long.\"}\nmodel=claude-opus-5-5. context_window_fallbacks=None. fallbacks=None.\n\nSet 'context_window_fallback' - https://docs.litellm.ai/docs/routing model","err_code":"BAD_REQUEST","status_code":400}`,
		],
		[
			"Anthropic's request byte cap",
			'413 {"type":"error","error":{"type":"request_too_large","message":"Request exceeds the maximum allowed number of bytes."}}',
		],
		["a gateway body-size limit", "413 Payload Too Large"],
	])("should compact and retry after %s, far below the token window", async (_label, errorMessage) => {
		let callCount = 0;
		session.agent.streamFn = () => {
			callCount += 1;
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				// Byte caps reject requests whose token count is far below the context window.
				const message = callCount === 1 ? createAssistant("error", errorMessage) : createAssistant("stop");
				stream.push({ type: "start", partial: message });
				if (message.stopReason === "error") {
					stream.push({ type: "error", reason: "error", error: message });
				} else {
					stream.push({ type: "done", reason: "stop", message });
				}
			});
			return stream;
		};
		const events: Array<{ type: string; reason?: string; willRetry?: boolean; errorMessage?: string }> = [];
		session.subscribe((event) => {
			if (event.type === "auto_compaction_start") events.push({ type: event.type, reason: event.reason });
			if (event.type === "auto_compaction_end") {
				events.push({ type: event.type, willRetry: event.willRetry, errorMessage: event.errorMessage });
			}
			if (event.type === "auto_retry_start" || event.type === "auto_retry_end") events.push({ type: event.type });
		});

		compactGate.hold();
		let settled = false;
		const prompted = session.prompt("describe these slides").then(() => {
			settled = true;
		});

		// The rejected run has ended and compaction is in flight: prompt() must still be waiting.
		await vi.advanceTimersByTimeAsync(0);
		expect(events).toEqual([{ type: "auto_compaction_start", reason: "overflow" }]);
		expect(settled).toBe(false);

		// Compaction is done, but the compacted retry starts on a timer: still waiting.
		compactGate.release();
		await vi.advanceTimersByTimeAsync(50);
		expect(events).toHaveLength(2);
		expect(settled).toBe(false);

		await vi.advanceTimersByTimeAsync(50);
		await prompted;

		// prompt() resolved only once the compacted retry ended, so its answer is already the last message.
		expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		expect(events).toEqual([
			{ type: "auto_compaction_start", reason: "overflow" },
			{ type: "auto_compaction_end", willRetry: true, errorMessage: undefined },
		]);
		expect(compactGate.calls).toBe(1);
		expect(callCount).toBe(2);
	});

	it("resolves prompt() when overflow recovery gives up", async () => {
		const calls = rejectEveryRequestForSize();
		compactGate.failFirstN = 1;
		const compactionErrors: Array<string | undefined> = [];
		session.subscribe((event) => {
			if (event.type === "auto_compaction_end") compactionErrors.push(event.errorMessage);
		});

		await session.prompt("describe these slides");

		expect(compactionErrors).toEqual(["Context overflow recovery failed: summary failed"]);
		expect(calls()).toBe(1);
		// The rejected response was removed to compact and retry, so nothing answers the prompt.
		expect(session.agent.state.messages.at(-1)?.role).toBe("user");
	});

	it("resolves prompt() when the compacted retry cannot start", async () => {
		rejectEveryRequestForSize();
		const continueSpy = vi
			.spyOn(session.agent, "continue")
			.mockRejectedValue(new Error("No messages to continue from"));
		const warningSpy = vi.spyOn(session, "warnInSession").mockImplementation(() => {});

		const prompted = session.prompt("describe these slides");
		await vi.advanceTimersByTimeAsync(100);
		await prompted;

		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(warningSpy).toHaveBeenCalledWith(
			"Agent failed to continue after compaction: No messages to continue from",
		);
	});

	it("releases prompt() when the session is aborted during overflow recovery", async () => {
		rejectEveryRequestForSize();
		compactGate.hold();
		let settled = false;
		const prompted = session.prompt("describe these slides").then(() => {
			settled = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(settled).toBe(false);

		await session.abort();
		await prompted;

		expect(settled).toBe(true);
		session.abortCompaction();
		compactGate.release();
	});

	it.each(RETRIED_THEN_REJECTED_FOR_SIZE)(
		"should send the compacted request when a retried request is rejected for its size after %s",
		async (_label, retryableError, sizeRejection) => {
			settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } });
			const calls = respondInSequence(retryableError, sizeRejection, { answer: "The slides show the roadmap." });
			const events: Array<{ type: string; reason?: string; willRetry?: boolean; success?: boolean }> = [];
			session.subscribe((event) => {
				if (event.type === "auto_retry_start") events.push({ type: event.type });
				if (event.type === "auto_retry_end") events.push({ type: event.type, success: event.success });
				if (event.type === "auto_compaction_start") events.push({ type: event.type, reason: event.reason });
				if (event.type === "auto_compaction_end") events.push({ type: event.type, willRetry: event.willRetry });
			});

			const prompted = session.prompt("describe these slides");
			await vi.advanceTimersByTimeAsync(200);
			await prompted;

			// Backoff retry, then one compact-and-retry that actually sends the compacted request.
			expect(events).toEqual([
				{ type: "auto_retry_start" },
				{ type: "auto_retry_end", success: false },
				{ type: "auto_compaction_start", reason: "overflow" },
				{ type: "auto_compaction_end", willRetry: true },
			]);
			expect(compactGate.calls).toBe(1);
			expect(calls()).toBe(3);
			expect(session.agent.state.messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "stop",
				content: [{ type: "text", text: "The slides show the roadmap." }],
			});
			// Both failed attempts stay in the session as history, but not in the context.
			const isError = (message: { role: string; stopReason?: string }) =>
				message.role === "assistant" && message.stopReason === "error";
			expect(session.agent.state.messages.filter((message) => isError(message as never))).toEqual([]);
			const persistedErrors = sessionManager
				.getEntries()
				.flatMap((entry) => (entry.type === "message" && isError(entry.message as never) ? [entry.message] : []));
			expect(persistedErrors.map((message) => (message as AssistantMessage).errorMessage)).toEqual([
				retryableError,
				sizeRejection,
			]);
		},
	);

	it("should remove every trailing error a threshold compaction rebuilds and resume the interrupted turn", async () => {
		// Exhausted retries leave every failed attempt in the session; only the last is in the context.
		const user = {
			role: "user" as const,
			content: [{ type: "text" as const, text: "hello" }],
			timestamp: Date.now() - 1,
		};
		const lastAttempt = createAssistant("error", "529 overloaded_error");
		sessionManager.appendMessage(user);
		sessionManager.appendMessage(createAssistant("error", "529 overloaded_error"));
		sessionManager.appendMessage(lastAttempt);
		session.agent.replaceMessages([user, lastAttempt]);
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		await runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(100);

		expect(session.agent.state.messages.map((message) => message.role)).toEqual(["compactionSummary", "user"]);
		expect(continueSpy).toHaveBeenCalledTimes(1);
	});

	describe("print mode", () => {
		/** First request rejected for its size, then the compacted retry answers. */
		function rejectFirstRequestForSize(answer: string): () => number {
			let callCount = 0;
			session.agent.streamFn = () => {
				callCount += 1;
				const stream = new MockAssistantStream();
				queueMicrotask(() => {
					const message =
						callCount === 1 ? createAssistant("error", "413 Payload Too Large") : createAssistant("stop");
					if (message.stopReason === "stop") message.content = [{ type: "text", text: answer }];
					stream.push({ type: "start", partial: message });
					if (message.stopReason === "error") {
						stream.push({ type: "error", reason: "error", error: message });
					} else {
						stream.push({ type: "done", reason: "stop", message });
					}
				});
				return stream;
			};
			return () => callCount;
		}

		function captureOutput(): { stdout: string[]; errors: unknown[] } {
			const stdout: string[] = [];
			vi.spyOn(outputGuard, "writeRawStdout").mockImplementation((text) => {
				stdout.push(text);
			});
			vi.spyOn(outputGuard, "flushRawStdout").mockResolvedValue();
			const errors: unknown[] = [];
			vi.spyOn(log, "error").mockImplementation((message) => {
				errors.push(message);
			});
			return { stdout, errors };
		}

		it("prints the answer of the compacted retry after a request is rejected for its size", async () => {
			const calls = rejectFirstRequestForSize("The slides show the roadmap.");
			const output = captureOutput();

			const run = runPrintMode(session, { mode: "text", initialMessage: "describe these slides" });
			await vi.advanceTimersByTimeAsync(100);
			const exitCode = await run;

			expect(calls()).toBe(2);
			expect(compactGate.calls).toBe(1);
			expect(output.stdout).toEqual(["The slides show the roadmap.\n"]);
			expect(output.errors).toEqual([]);
			expect(exitCode).toBe(0);
		});

		it("fails loudly when recovery from a size rejection gives up", async () => {
			const calls = rejectFirstRequestForSize("unreachable");
			compactGate.failFirstN = 1;
			const output = captureOutput();

			const exitCode = await runPrintMode(session, { mode: "text", initialMessage: "describe these slides" });

			expect(calls()).toBe(1);
			expect(output.stdout).toEqual([]);
			expect(output.errors).toEqual(["Context overflow recovery failed: summary failed"]);
			expect(exitCode).toBe(1);
		});

		it("reports the rejection when recovery ends without an error of its own", async () => {
			const calls = rejectFirstRequestForSize("unreachable");
			const output = captureOutput();
			compactGate.hold();

			const run = runPrintMode(session, { mode: "text", initialMessage: "describe these slides" });
			// A cancelled compaction ends without a result or an error message, and no retry follows.
			await vi.advanceTimersByTimeAsync(0);
			session.abortCompaction();
			compactGate.release();
			const exitCode = await run;

			expect(calls()).toBe(1);
			expect(output.stdout).toEqual([]);
			expect(output.errors).toEqual(["413 Payload Too Large"]);
			expect(exitCode).toBe(1);
		});

		it.each(RETRIED_THEN_REJECTED_FOR_SIZE)(
			"prints the answer of the compacted retry when a retried request is rejected for its size after %s",
			async (_label, retryableError, sizeRejection) => {
				settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } });
				const calls = respondInSequence(retryableError, sizeRejection, { answer: "The slides show the roadmap." });
				const output = captureOutput();

				const run = runPrintMode(session, { mode: "text", initialMessage: "describe these slides" });
				await vi.advanceTimersByTimeAsync(200);
				const exitCode = await run;

				expect(calls()).toBe(3);
				expect(compactGate.calls).toBe(1);
				expect(output.stdout).toEqual(["The slides show the roadmap.\n"]);
				expect(output.errors).toEqual([]);
				expect(exitCode).toBe(0);
			},
		);
	});

	it("should not compact genuine output-limit exhaustion that could fit in context", async () => {
		const model = session.model!;
		const message = createAssistant(
			"error",
			"Response truncated at the configured output token limit after 3 attempts",
		);
		message.usage.input = Math.max(1, model.contextWindow - model.maxTokens - 1);
		message.usage.output = 1;
		message.usage.totalTokens = message.usage.input + message.usage.output;
		seedConversation(message);
		const runAutoCompactionSpy = vi
			.spyOn(
				session as unknown as {
					_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
				},
				"_runAutoCompaction",
			)
			.mockResolvedValue();
		const checkCompaction = (
			session as unknown as {
				_checkCompaction: (assistantMessage: AssistantMessage, skipAbortedCheck?: boolean) => Promise<void>;
			}
		)._checkCompaction.bind(session);

		await checkCompaction(message);

		expect(runAutoCompactionSpy).not.toHaveBeenCalled();
	});

	it("should not compact repeatedly after overflow recovery already attempted", async () => {
		const model = session.model!;
		const overflowMessage: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: "prompt is too long",
			timestamp: Date.now(),
		};

		const runAutoCompactionSpy = vi
			.spyOn(
				session as unknown as {
					_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
				},
				"_runAutoCompaction",
			)
			.mockResolvedValue();

		const events: Array<{ type: string; errorMessage?: string }> = [];
		session.subscribe((event) => {
			if (event.type === "auto_compaction_end") {
				events.push({ type: event.type, errorMessage: event.errorMessage });
			}
		});

		const checkCompaction = (
			session as unknown as {
				_checkCompaction: (assistantMessage: AssistantMessage, skipAbortedCheck?: boolean) => Promise<void>;
			}
		)._checkCompaction.bind(session);

		await checkCompaction(overflowMessage);
		await checkCompaction({ ...overflowMessage, timestamp: Date.now() + 1 });

		expect(runAutoCompactionSpy).toHaveBeenCalledTimes(1);
		expect(events).toContainEqual({
			type: "auto_compaction_end",
			errorMessage:
				"Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
		});
	});

	it("should ignore stale pre-compaction assistant usage on pre-prompt compaction checks", async () => {
		const model = session.model!;
		const staleAssistantTimestamp = Date.now() - 10_000;
		const staleAssistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "large response before compaction" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 600_000,
				output: 10_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 610_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: staleAssistantTimestamp,
		};

		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "before compaction" }],
			timestamp: staleAssistantTimestamp - 1000,
		});
		sessionManager.appendMessage(staleAssistant);

		const firstKeptEntryId = sessionManager.getEntries()[0]!.id;
		sessionManager.appendCompaction("summary", firstKeptEntryId, staleAssistant.usage.totalTokens, undefined, false);

		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "session recovery payload" }],
			timestamp: Date.now(),
		});

		const runAutoCompactionSpy = vi
			.spyOn(
				session as unknown as {
					_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
				},
				"_runAutoCompaction",
			)
			.mockResolvedValue();

		const checkCompaction = (
			session as unknown as {
				_checkCompaction: (assistantMessage: AssistantMessage, skipAbortedCheck?: boolean) => Promise<void>;
			}
		)._checkCompaction.bind(session);

		await checkCompaction(staleAssistant, false);

		expect(runAutoCompactionSpy).not.toHaveBeenCalled();
	});

	it("should trigger threshold compaction for error messages using last successful usage", async () => {
		const model = session.model!;
		const nearLimitTokens = model.contextWindow - 10_000;

		// A successful assistant message with high token usage (near context limit)
		const successfulAssistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "large successful response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: nearLimitTokens,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: nearLimitTokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};

		// An error message (e.g. 529 overloaded) with no useful usage data
		const errorAssistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: "529 overloaded",
			timestamp: Date.now() + 1000,
		};

		// Put both messages into agent state so estimateContextTokens can find the successful one
		session.agent.replaceMessages([
			{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() - 1000 },
			successfulAssistant,
			{ role: "user", content: [{ type: "text", text: "another prompt" }], timestamp: Date.now() + 500 },
			errorAssistant,
		]);

		const runAutoCompactionSpy = vi
			.spyOn(
				session as unknown as {
					_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
				},
				"_runAutoCompaction",
			)
			.mockResolvedValue();

		const checkCompaction = (
			session as unknown as {
				_checkCompaction: (assistantMessage: AssistantMessage, skipAbortedCheck?: boolean) => Promise<void>;
			}
		)._checkCompaction.bind(session);

		await checkCompaction(errorAssistant);

		expect(runAutoCompactionSpy).toHaveBeenCalledWith("threshold", false, false);
	});

	it("should not trigger threshold compaction for error messages when no prior usage exists", async () => {
		const model = session.model!;

		// An error message with no prior successful assistant in context
		const errorAssistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: "529 overloaded",
			timestamp: Date.now(),
		};

		session.agent.replaceMessages([
			{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() - 1000 },
			errorAssistant,
		]);

		const runAutoCompactionSpy = vi
			.spyOn(
				session as unknown as {
					_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
				},
				"_runAutoCompaction",
			)
			.mockResolvedValue();

		const checkCompaction = (
			session as unknown as {
				_checkCompaction: (assistantMessage: AssistantMessage, skipAbortedCheck?: boolean) => Promise<void>;
			}
		)._checkCompaction.bind(session);

		await checkCompaction(errorAssistant);

		expect(runAutoCompactionSpy).not.toHaveBeenCalled();
	});

	it("should not trigger threshold compaction for error messages when only kept pre-compaction usage exists", async () => {
		const model = session.model!;
		const preCompactionTimestamp = Date.now() - 10_000;

		// A "kept" assistant message from before compaction with high usage
		const keptAssistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "kept response from before compaction" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 180_000,
				output: 10_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 190_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: preCompactionTimestamp,
		};

		// Record the kept assistant in the session and create a compaction after it
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "before compaction" }],
			timestamp: preCompactionTimestamp - 1000,
		});
		sessionManager.appendMessage(keptAssistant);
		const firstKeptEntryId = sessionManager.getEntries()[0]!.id;
		sessionManager.appendCompaction("summary", firstKeptEntryId, keptAssistant.usage.totalTokens, undefined, false);

		// Post-compaction error message
		const errorAssistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: "529 overloaded",
			timestamp: Date.now(),
		};

		// Agent state has the kept assistant (pre-compaction) and the error (post-compaction)
		session.agent.replaceMessages([
			{ role: "user", content: [{ type: "text", text: "kept user msg" }], timestamp: preCompactionTimestamp - 1000 },
			keptAssistant,
			{ role: "user", content: [{ type: "text", text: "new prompt" }], timestamp: Date.now() - 500 },
			errorAssistant,
		]);

		const runAutoCompactionSpy = vi
			.spyOn(
				session as unknown as {
					_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
				},
				"_runAutoCompaction",
			)
			.mockResolvedValue();

		const checkCompaction = (
			session as unknown as {
				_checkCompaction: (assistantMessage: AssistantMessage, skipAbortedCheck?: boolean) => Promise<void>;
			}
		)._checkCompaction.bind(session);

		await checkCompaction(errorAssistant);

		// Should NOT compact because the only usage data is from a kept pre-compaction message
		expect(runAutoCompactionSpy).not.toHaveBeenCalled();
	});

	describe("Auto-compaction check serialization", () => {
		function createCompactionCheck() {
			return (
				session as unknown as {
					_checkCompaction: (
						message: AssistantMessage,
						skipAbortedCheck?: boolean,
						requestWillFollow?: boolean,
					) => Promise<void>;
				}
			)._checkCompaction.bind(session);
		}

		it("should serialize a pre-prompt check behind an in-flight agent_end compaction", async () => {
			const model = session.model!;
			const assistant = createAssistant("stop");
			assistant.usage.totalTokens = model.contextWindow - 5_000;
			seedConversation(assistant);

			const events: Array<{ type: string; willRetry?: boolean; errorMessage?: string }> = [];
			session.subscribe((event) => {
				if (event.type === "auto_compaction_start") {
					events.push({ type: event.type });
				} else if (event.type === "auto_compaction_end") {
					events.push({ type: event.type, willRetry: event.willRetry, errorMessage: event.errorMessage });
				}
			});

			const checkCompaction = createCompactionCheck();

			// Hold the in-flight compaction open so the race window stays open.
			compactGate.hold();

			// The agent_end check starts compacting while the user's next prompt arrives.
			const first = checkCompaction(assistant);
			await vi.advanceTimersByTimeAsync(0);
			expect(compactGate.calls).toBe(1);
			expect(events).toEqual([{ type: "auto_compaction_start" }]);
			expect(session.isCompacting).toBe(true);

			// The pre-prompt check must queue behind the in-flight compaction
			// instead of starting a second one in parallel.
			const second = checkCompaction(assistant, false, true);
			await vi.advanceTimersByTimeAsync(0);
			expect(compactGate.calls).toBe(1);

			compactGate.release();
			await first;
			expect(compactGate.maxConcurrent).toBe(1);
			expect(events).toEqual([{ type: "auto_compaction_start" }, { type: "auto_compaction_end", willRetry: false }]);

			// The queued check re-evaluates against the rebuilt context: the last
			// assistant's usage predates the compaction boundary, so it skips.
			await second;
			expect(compactGate.calls).toBe(1);
			expect(sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
			expect(session.isCompacting).toBe(false);
		});

		it("should let a queued check retry after a failed in-flight compaction", async () => {
			const model = session.model!;
			const assistant = createAssistant("stop");
			assistant.usage.totalTokens = model.contextWindow - 5_000;
			seedConversation(assistant);

			const events: Array<{ type: string; errorMessage?: string }> = [];
			session.subscribe((event) => {
				if (event.type === "auto_compaction_end") {
					events.push({ type: event.type, errorMessage: event.errorMessage });
				}
			});

			const checkCompaction = createCompactionCheck();

			compactGate.hold();
			compactGate.failFirstN = 1; // the in-flight compaction will fail

			const first = checkCompaction(assistant);
			await vi.advanceTimersByTimeAsync(0);
			expect(compactGate.calls).toBe(1);
			expect(events).toEqual([]);

			// A simple in-flight guard would drop this check; the serialization
			// chain must let it re-evaluate once the failed run settles.
			const second = checkCompaction(assistant, false, true);
			await vi.advanceTimersByTimeAsync(0);
			expect(compactGate.calls).toBe(1);

			compactGate.release();
			await first;
			await second;

			expect(compactGate.calls).toBe(2);
			expect(compactGate.maxConcurrent).toBe(1);
			expect(events).toEqual([
				{ type: "auto_compaction_end", errorMessage: "Auto-compaction failed: summary failed" },
				{ type: "auto_compaction_end" },
			]);
			expect(sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
			expect(session.isCompacting).toBe(false);
		});
	});

	it("cancels a fired continuation handoff without stale continuation or pending recovery", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		let releaseInput!: () => void;
		const input = new Promise<void>((resolve) => {
			releaseInput = resolve;
		});
		const extensionRunner = {
			hasHandlers: vi.fn((event: string) => event === "input"),
			emitInput: vi.fn(() => input.then(() => ({ action: "handled" as const }))),
			emit: vi.fn().mockResolvedValue({}),
			emitBeforeAgentStart: vi.fn().mockResolvedValue({}),
			getCommand: vi.fn(),
			createCommandContext: vi.fn(),
			emitError: vi.fn(),
		};
		(session as unknown as { _extensionRunner: typeof extensionRunner })._extensionRunner = extensionRunner;
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const warningSpy = vi.spyOn(session, "warnInSession").mockImplementation(() => {});

		await runAutoCompactionForTest("overflow", true);
		const prompted = session.prompt("post-release prompt");
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(100);

		const internals = session as unknown as {
			_automaticContinuationTimers: Set<unknown>;
			_automaticContinuationHandoffs: Set<unknown>;
			_recoveryPromise: Promise<void>;
			_recoveryResolve: () => void;
		};
		expect(internals._automaticContinuationTimers.size).toBe(0);
		expect(internals._automaticContinuationHandoffs.size).toBe(1);
		const recovery = Promise.withResolvers<void>();
		internals._recoveryPromise = recovery.promise;
		internals._recoveryResolve = recovery.resolve;
		let recoverySettled = false;
		void recovery.promise.then(() => {
			recoverySettled = true;
		});
		const rejection = expect(prompted).rejects.toThrow("Auto-compaction cancelled");

		session.abortCompaction();
		releaseInput();
		await rejection;
		await recovery.promise;
		await Promise.resolve();
		expect(recoverySettled).toBe(true);

		await vi.advanceTimersByTimeAsync(100);
		expect(continueSpy).not.toHaveBeenCalled();
		expect(warningSpy).not.toHaveBeenCalled();
	});

	it("delivers held queue-only input when abort follows its handoff", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		compactGate.hold();
		let finishRun!: () => void;
		const runGate = new Promise<void>((resolve) => {
			finishRun = resolve;
		});
		const requestContexts: string[][] = [];
		session.agent.streamFn = (_requestModel, context) => {
			requestContexts.push(context.messages.map((message) => noticeText(message)));
			const stream = new MockAssistantStream();
			const message = createAssistant("stop");
			queueMicrotask(() => {
				stream.push({ type: "start", partial: message });
			});
			void runGate.then(() => {
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};
		const continueSpy = vi.spyOn(session.agent, "continue");
		const compacting = runAutoCompactionForTest("overflow", true);
		await vi.advanceTimersByTimeAsync(0);
		const heldSteer = session.steer("held steer");
		compactGate.release();
		await compacting;
		await heldSteer;
		for (let i = 0; i < 20 && !session.agent.state.isStreaming; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		expect(session.agent.state.isStreaming).toBe(true);

		session.abortCompaction();
		finishRun();
		await session.agent.waitForIdle();
		await vi.advanceTimersByTimeAsync(100);
		await session.agent.waitForIdle();

		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(requestContexts.flat().filter((text) => text === "held steer")).toHaveLength(1);
		expect(session.agent.state.messages.filter((message) => noticeText(message) === "held steer")).toHaveLength(1);
	});

	it("delivers held queue-only input through continuation without a later prompt", async () => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		const requestContexts = captureRequestContexts();
		const compacting = runAutoCompactionForTest("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		const heldSteer = session.steer("held steer");
		compactGate.release();
		await compacting;
		await heldSteer;
		await vi.advanceTimersByTimeAsync(100);
		await session.agent.waitForIdle();

		expect(requestContexts).toHaveLength(1);
		expect(requestContexts[0].some((text) => text.includes("held steer"))).toBe(true);
		expect(session.pendingMessageCount).toBe(0);
	});

	it.each(["steer", "followUp"] as const)("keeps post-release %s input ahead of a later raw prompt", async (mode) => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		const requestContexts = captureRequestContexts();
		const compacting = runAutoCompactionForTest("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		const heldInput = mode === "followUp" ? session.followUp("queue first") : session.steer("queue first");
		compactGate.release();
		await compacting;
		await heldInput;
		const later = session.prompt("later prompt");
		await later;
		await vi.advanceTimersByTimeAsync(100);
		await session.agent.waitForIdle();

		const requestOrder = requestContexts.flat();
		expect(requestOrder.indexOf("queue first")).toBeLessThan(requestOrder.indexOf("later prompt"));
	});

	it("keeps pre-prepared prompts in arrival order during a drain", async () => {
		seedConversation(createAssistant("stop"));
		let releaseA!: () => void;
		let releaseB!: () => void;
		const gateA = new Promise<void>((resolve) => {
			releaseA = resolve;
		});
		const gateB = new Promise<void>((resolve) => {
			releaseB = resolve;
		});
		const extensionRunner = {
			hasHandlers: vi.fn(() => false),
			emitInput: vi.fn().mockResolvedValue({ action: "continue" }),
			emit: vi.fn().mockResolvedValue({}),
			emitBeforeAgentStart: vi.fn((text: string) => (text === "A" ? gateA : gateB).then(() => ({}))),
			getCommand: vi.fn(),
			createCommandContext: vi.fn(),
			emitError: vi.fn(),
		};
		(session as unknown as { _extensionRunner: typeof extensionRunner })._extensionRunner = extensionRunner;
		let finishFirstRun!: () => void;
		const firstRun = new Promise<void>((resolve) => {
			finishFirstRun = resolve;
		});
		const promptSpy = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
			session.agent.state.isStreaming = true;
			await firstRun;
			session.agent.state.isStreaming = false;
		});
		const steerSpy = vi.spyOn(session.agent, "steer").mockImplementation(() => {});
		const originalA = session.prompt("A");
		const originalB = session.prompt("B");
		for (let i = 0; i < 20 && extensionRunner.emitBeforeAgentStart.mock.calls.length < 2; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		expect(extensionRunner.emitBeforeAgentStart).toHaveBeenCalledTimes(2);

		compactGate.hold();
		const compacting = runAutoCompactionForTest("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		compactGate.release();
		await compacting;

		releaseB();
		await vi.advanceTimersByTimeAsync(0);
		expect(promptSpy).not.toHaveBeenCalled();

		releaseA();
		for (let i = 0; i < 20 && promptSpy.mock.calls.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(promptSpy.mock.calls[0][0])).toContain("A");
		for (let i = 0; i < 20 && steerSpy.mock.calls.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		expect(noticeText(steerSpy.mock.calls[0]?.[0])).toBe("B");
		finishFirstRun();
		await Promise.all([originalA, originalB]);
		await vi.advanceTimersByTimeAsync(100);
	});

	it("settles the current drain when successive compactions wait on one input hook", async () => {
		seedConversation(createAssistant("stop"));
		let releaseInput!: () => void;
		const input = new Promise<void>((resolve) => {
			releaseInput = resolve;
		});
		const extensionRunner = {
			hasHandlers: vi.fn((event: string) => event === "input"),
			emitInput: vi.fn(() => input.then(() => ({ action: "continue" as const }))),
			emit: vi.fn().mockResolvedValue({}),
			emitBeforeAgentStart: vi.fn().mockResolvedValue({}),
			getCommand: vi.fn(),
			createCommandContext: vi.fn(),
			emitError: vi.fn(),
		};
		(session as unknown as { _extensionRunner: typeof extensionRunner })._extensionRunner = extensionRunner;
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue();

		const original = session.prompt("held across compactions");
		await vi.advanceTimersByTimeAsync(0);
		expect(extensionRunner.emitInput).toHaveBeenCalledTimes(1);

		compactGate.hold();
		const firstCompaction = runAutoCompactionForTest("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		compactGate.release();
		await firstCompaction;

		compactGate.hold();
		const secondCompaction = runAutoCompactionForTest("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		compactGate.release();
		await secondCompaction;

		releaseInput();
		for (let i = 0; i < 20 && promptSpy.mock.calls.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}

		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(promptSpy.mock.calls[0][0])).toContain("held across compactions");
		await original;
		await Promise.all([firstCompaction, secondCompaction]);
	});

	it("delivers queue-only input submitted by a successful compaction end listener", async () => {
		seedConversation(createAssistant("stop"));
		const requestContexts = captureRequestContexts();
		let endDelivery: Promise<void> | undefined;
		session.subscribe((event) => {
			if (event.type !== "auto_compaction_end" || !event.result) return;
			endDelivery = session.steer("end-event steer");
		});
		await runAutoCompactionForTest("threshold", false);
		await endDelivery;
		await vi.advanceTimersByTimeAsync(100);
		await session.agent.waitForIdle();

		expect(requestContexts).toHaveLength(1);
		expect(requestContexts[0].some((text) => text.includes("end-event steer"))).toBe(true);
	});

	it("preserves arrival order across queue-only delivery modes", async () => {
		seedConversation(createAssistant("stop"));
		compactGate.hold();
		const requestContexts = captureRequestContexts();
		const compacting = runAutoCompactionForTest("threshold", false);
		await vi.advanceTimersByTimeAsync(0);
		const first = session.followUp("follow first");
		const second = session.steer("steer second");
		compactGate.release();
		await compacting;
		await Promise.all([first, second]);
		await vi.advanceTimersByTimeAsync(100);
		await session.agent.waitForIdle();

		const requestOrder = requestContexts.flat();
		expect(requestOrder.indexOf("follow first")).toBeLessThan(requestOrder.indexOf("steer second"));
	});

	it("preserves mixed queue-only order with a scheduled continuation", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		compactGate.hold();
		const requestContexts = captureRequestContexts();
		const compacting = runAutoCompactionForTest("overflow", true);
		await vi.advanceTimersByTimeAsync(0);
		const first = session.followUp("follow first");
		const second = session.steer("steer second");
		compactGate.release();
		await compacting;
		await Promise.all([first, second]);
		await vi.advanceTimersByTimeAsync(100);
		await session.agent.waitForIdle();

		const requestOrder = requestContexts.flat();
		expect(requestOrder.indexOf("follow first")).toBeGreaterThanOrEqual(0);
		expect(requestOrder.indexOf("steer second")).toBeGreaterThan(requestOrder.indexOf("follow first"));
		expect(session.agent.state.messages.filter((message) => noticeText(message) === "follow first")).toHaveLength(1);
		expect(session.agent.state.messages.filter((message) => noticeText(message) === "steer second")).toHaveLength(1);
	});

	it("keeps a later raw prompt behind earlier held inputs during handoff", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		compactGate.hold();
		const requestContexts = captureRequestContexts();
		let later: Promise<void> | undefined;
		const originalFollowUp = session.agent.followUp.bind(session.agent);
		vi.spyOn(session.agent, "followUp").mockImplementation((message) => {
			if (later === undefined && JSON.stringify(message).includes("follow first")) {
				// Submit C during A's handoff, before the drain can dispatch earlier held B.
				later = session.prompt("later prompt");
			}
			return originalFollowUp(message);
		});
		const compacting = runAutoCompactionForTest("overflow", true);
		await vi.advanceTimersByTimeAsync(0);
		const first = session.followUp("follow first");
		const second = session.steer("steer second");
		compactGate.release();
		await compacting;
		for (let i = 0; i < 20 && later === undefined; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		expect(later).toBeDefined();

		await Promise.all([first, second, later]);
		await vi.advanceTimersByTimeAsync(100);
		await session.agent.waitForIdle();

		const requestOrder = requestContexts.flat();
		expect(requestOrder.indexOf("follow first")).toBeGreaterThanOrEqual(0);
		expect(requestOrder.indexOf("steer second")).toBeGreaterThan(requestOrder.indexOf("follow first"));
		expect(requestOrder.indexOf("later prompt")).toBeGreaterThan(requestOrder.indexOf("steer second"));
	});

	it("preserves raw, follow-up, and steering order in real request contexts", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		compactGate.hold();
		const requestContexts = captureRequestContexts();
		const compacting = runAutoCompactionForTest("overflow", true);
		await vi.advanceTimersByTimeAsync(0);
		const first = session.prompt("first raw");
		const second = session.followUp("second follow");
		const third = session.steer("third steer");
		compactGate.release();
		await compacting;
		await Promise.all([first, second, third]);
		await vi.advanceTimersByTimeAsync(100);
		await session.agent.waitForIdle();

		const requestOrder = requestContexts.flat();
		const firstIndex = requestOrder.indexOf("first raw");
		const secondIndex = requestOrder.indexOf("second follow");
		const thirdIndex = requestOrder.indexOf("third steer");
		expect(firstIndex).toBeGreaterThanOrEqual(0);
		expect(secondIndex).toBeGreaterThan(firstIndex);
		expect(thirdIndex).toBeGreaterThan(secondIndex);
		expect(session.agent.state.messages.filter((message) => noticeText(message) === "second follow")).toHaveLength(1);
		expect(session.agent.state.messages.filter((message) => noticeText(message) === "third steer")).toHaveLength(1);
	});

	it("does not schedule continuation after a synchronous clear in the compaction end listener", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		compactGate.hold();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const warningSpy = vi.spyOn(session, "warnInSession").mockImplementation(() => {});
		session.subscribe((event) => {
			if (event.type === "auto_compaction_end" && event.result) session.clearQueue();
		});

		const compacting = runAutoCompactionForTest("overflow", true);
		await vi.advanceTimersByTimeAsync(0);
		const held = session.steer("clear me");
		const heldRejection = expect(held).rejects.toThrow("Queued message cleared");
		compactGate.release();
		await compacting;
		await heldRejection;
		await vi.advanceTimersByTimeAsync(100);

		expect(continueSpy).not.toHaveBeenCalled();
		expect(warningSpy).not.toHaveBeenCalled();
		expect(session.agent.hasQueuedMessages()).toBe(false);
		expect(session.agent.state.messages.some((message) => noticeText(message) === "clear me")).toBe(false);
	});

	it("delivers a raw queued handoff when abort follows its handoff", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		session.agent.steer({
			role: "user",
			content: [{ type: "text", text: "existing queue" }],
			timestamp: Date.now(),
		});
		compactGate.hold();
		const requestContexts: string[][] = [];
		let callCount = 0;
		let finishFirstRun!: () => void;
		const firstRun = new Promise<void>((resolve) => {
			finishFirstRun = resolve;
		});
		session.agent.streamFn = (_requestModel, context) => {
			requestContexts.push(context.messages.map((message) => noticeText(message)));
			const stream = new MockAssistantStream();
			const message = createAssistant("stop");
			const requestIndex = callCount++;
			queueMicrotask(() => {
				stream.push({ type: "start", partial: message });
			});
			if (requestIndex === 0) {
				void firstRun.then(() => {
					stream.push({ type: "done", reason: "stop", message });
				});
			} else {
				queueMicrotask(() => {
					stream.push({ type: "done", reason: "stop", message });
				});
			}
			return stream;
		};
		const continueSpy = vi.spyOn(session.agent, "continue");
		const compacting = runAutoCompactionForTest("overflow", true);
		await vi.advanceTimersByTimeAsync(0);
		const heldRaw = session.prompt("held raw", { streamingBehavior: "steer" });
		compactGate.release();
		await compacting;
		for (let i = 0; i < 20 && !session.agent.state.isStreaming; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		expect(session.agent.state.isStreaming).toBe(true);
		await heldRaw;

		session.abortCompaction();
		finishFirstRun();
		await session.agent.waitForIdle();
		await vi.advanceTimersByTimeAsync(100);
		await session.agent.waitForIdle();

		expect(requestContexts.flat().filter((text) => text === "held raw")).toHaveLength(1);
		expect(session.agent.state.messages.filter((message) => noticeText(message) === "held raw")).toHaveLength(1);
		expect(continueSpy).toHaveBeenCalledTimes(1);
	});

	it("keeps recovery pending when abort follows a gated replacement agent_end", async () => {
		compactGate.hold();
		const agentEndGate = Promise.withResolvers<void>();
		const agentEndStarted = Promise.withResolvers<void>();
		let callCount = 0;
		session.agent.streamFn = () => {
			callCount += 1;
			const stream = new MockAssistantStream();
			const message = callCount === 1 ? createAssistant("error", "413 Payload Too Large") : createAssistant("stop");
			if (callCount > 1) message.content = [{ type: "text", text: "held answer" }];
			queueMicrotask(() => {
				stream.push({ type: "start", partial: message });
				if (callCount === 1) {
					stream.push({ type: "error", reason: "error", error: message });
				} else {
					stream.push({ type: "done", reason: "stop", message });
				}
			});
			return stream;
		};
		const extensionRunner = {
			hasExtensions: true,
			hasHandlers: vi.fn(() => false),
			emit: vi.fn((event: { type: string; messages?: object[] }) => {
				if (
					event.type === "agent_end" &&
					event.messages?.some((message) => noticeText(message) === "held answer")
				) {
					agentEndStarted.resolve();
					return agentEndGate.promise;
				}
				return Promise.resolve({});
			}),
			emitBeforeAgentStart: vi.fn().mockResolvedValue({}),
			getCommand: vi.fn(),
			createCommandContext: vi.fn(),
			emitError: vi.fn(),
		};
		(session as unknown as { _extensionRunner: typeof extensionRunner })._extensionRunner = extensionRunner;
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		let originalSettled = false;
		const prompted = session.prompt("original prompt").then(() => {
			originalSettled = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(compactGate.inFlight).toBe(1);

		let heldSettled = false;
		const heldPrompt = session.prompt("held message").then(() => {
			heldSettled = true;
		});
		compactGate.release();
		await agentEndStarted.promise;
		expect(session.agent.state.isStreaming).toBe(false);

		session.abortCompaction();
		await vi.advanceTimersByTimeAsync(0);
		expect(originalSettled).toBe(false);
		expect(heldSettled).toBe(false);

		agentEndGate.resolve();
		await Promise.all([heldPrompt, prompted]);
		await vi.advanceTimersByTimeAsync(100);
		expect(continueSpy).not.toHaveBeenCalled();
	});
});
