import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@dreb/agent-core";
import { type AssistantMessage, type AssistantMessageEvent, EventStream, findModel } from "@dreb/ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { log } from "../src/core/logger.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import * as outputGuard from "../src/core/output-guard.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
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

	it("should hold an incoming prompt until in-flight compaction completes, then dispatch without warning", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		const order: string[] = [];
		const promptSpy = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
			order.push("prompt_dispatched");
		});
		const warningSpy = vi.spyOn(session, "warnInSession");
		session.subscribe((event) => {
			if (event.type === "auto_compaction_end") order.push("compaction_end");
		});

		compactGate.hold();
		const prompted = session.prompt("new work");
		await vi.advanceTimersByTimeAsync(0);
		expect(promptSpy).not.toHaveBeenCalled();
		expect(session.isCompacting).toBe(true);

		compactGate.release();
		await prompted;
		await vi.advanceTimersByTimeAsync(100);

		expect(order).toEqual(["compaction_end", "prompt_dispatched"]);
		expect(warningSpy).not.toHaveBeenCalledWith(expect.stringContaining("failed to continue"));
	});

	it("should skip a scheduled continuation silently when a run is already in flight", async () => {
		seedConversation(createAssistant("error", "prompt is too long"));
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const warningSpy = vi.spyOn(session, "warnInSession");
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
			}
		)._runAutoCompaction.bind(session);

		await runAutoCompaction("overflow", true);
		// A message delivered at the compaction boundary already started a run
		// against the compacted context.
		session.agent.state.isStreaming = true;
		await vi.advanceTimersByTimeAsync(100);

		expect(continueSpy).not.toHaveBeenCalled();
		expect(warningSpy).not.toHaveBeenCalled();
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
});
