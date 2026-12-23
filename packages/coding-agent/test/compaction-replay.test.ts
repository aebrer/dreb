import type { AgentMessage, ThinkingLevel } from "@dreb/agent-core";
import type { AssistantMessage, Model, Tool } from "@dreb/ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type CompactionPreparation,
	type CompactionSettings,
	compact,
	type ReplayContext,
	SUMMARIZATION_SYSTEM_PROMPT,
} from "../src/core/compaction/index.js";
import { createFileOps } from "../src/core/compaction/utils.js";

const { completeSimpleMock } = vi.hoisted(() => ({
	completeSimpleMock: vi.fn(),
}));

vi.mock("@dreb/ai", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@dreb/ai")>();
	return {
		...actual,
		completeSimple: completeSimpleMock,
	};
});

function createModel(reasoning: boolean): Model<"anthropic-messages"> {
	return {
		id: reasoning ? "reasoning-model" : "non-reasoning-model",
		name: reasoning ? "Reasoning Model" : "Non-reasoning Model",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 8192,
	};
}

function summaryResponse(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "reasoning-model",
		usage: {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function userMessage(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

const tools: Tool[] = [
	{
		name: "read",
		description: "Read files",
		parameters: { type: "object", properties: {} } as unknown as Tool["parameters"],
	},
];

function makePreparation(messages: AgentMessage[], settings: CompactionSettings): CompactionPreparation {
	return {
		firstKeptEntryId: "kept-entry",
		messagesToSummarize: messages,
		summarizeEntryIds: messages.map((_, i) => `entry-${i}`),
		turnPrefixMessages: [],
		turnPrefixEntryIds: [],
		isSplitTurn: false,
		tokensBefore: 1000,
		fileOps: createFileOps(),
		settings,
	};
}

function makeSplitPreparation(
	history: AgentMessage[],
	turnPrefix: AgentMessage[],
	settings: CompactionSettings,
): CompactionPreparation {
	return {
		firstKeptEntryId: "kept-entry",
		messagesToSummarize: history,
		summarizeEntryIds: history.map((_, i) => `history-${i}`),
		turnPrefixMessages: turnPrefix,
		turnPrefixEntryIds: turnPrefix.map((_, i) => `prefix-${i}`),
		isSplitTurn: true,
		tokensBefore: 1000,
		fileOps: createFileOps(),
		settings,
	};
}

function toolResultMessage(toolCallId: string, text: string): AgentMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: Date.now(),
	};
}

function makeReplay(overrides: Partial<ReplayContext> = {}): ReplayContext {
	return {
		systemPrompt: "REPLAY SYSTEM PROMPT",
		tools,
		thinkingLevel: "medium",
		contextWindow: 200000,
		hasTransformingExtensionHandlers: false,
		...overrides,
	};
}

const settings: CompactionSettings = { enabled: true, reserveTokens: 2000, keepRecentTokens: 20000 };

describe("replay-based compaction summarization", () => {
	beforeEach(() => {
		completeSimpleMock.mockReset();
	});

	it("replays the session system prompt, tools, and thinking level with the instruction appended", async () => {
		completeSimpleMock.mockResolvedValue(summaryResponse("## Goal\nReplayed summary"));

		const result = await compact(
			makePreparation([userMessage("first"), userMessage("second")], settings),
			createModel(true),
			"test-key",
			undefined,
			undefined,
			"compaction-session-uuid",
			makeReplay(),
		);

		expect(result.summary).toContain("Replayed summary");
		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		const [model, context, options] = completeSimpleMock.mock.calls[0];
		expect(model.id).toBe("reasoning-model");
		expect(context.systemPrompt).toBe("REPLAY SYSTEM PROMPT");
		expect(context.tools).toEqual(tools);
		expect(context.messages).toHaveLength(3);
		expect(context.messages.at(-1)?.role).toBe("user");
		expect(JSON.stringify(context.messages.at(-1))).toContain("Do not call any tools");
		expect(options).toMatchObject({
			maxTokens: 1600,
			reasoning: "medium",
			apiKey: "test-key",
			sessionId: "compaction-session-uuid",
		});
	});

	it("omits reasoning when the session thinking level is off", async () => {
		completeSimpleMock.mockResolvedValue(summaryResponse("## Goal\nOff summary"));

		await compact(
			makePreparation([userMessage("first")], settings),
			createModel(true),
			"test-key",
			undefined,
			undefined,
			undefined,
			makeReplay({ thinkingLevel: "off" as ThinkingLevel }),
		);

		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("reasoning");
	});

	it("falls back to the serialization path when the replay response calls a tool", async () => {
		completeSimpleMock
			.mockResolvedValueOnce({
				...summaryResponse(""),
				content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "x" } }],
			})
			.mockResolvedValueOnce(summaryResponse("## Goal\nFallback summary"));

		const result = await compact(
			makePreparation([userMessage("first")], settings),
			createModel(true),
			"test-key",
			undefined,
			undefined,
			undefined,
			makeReplay(),
		);

		expect(result.summary).toContain("Fallback summary");
		expect(completeSimpleMock).toHaveBeenCalledTimes(2);
		expect(completeSimpleMock.mock.calls[1][1].systemPrompt).toBe(SUMMARIZATION_SYSTEM_PROMPT);
	});

	it("falls back when the replay response is truncated or empty", async () => {
		completeSimpleMock
			.mockResolvedValueOnce(summaryResponse("partial", "length"))
			.mockResolvedValueOnce(summaryResponse("## Goal\nFallback summary"));

		const result = await compact(
			makePreparation([userMessage("first")], settings),
			createModel(true),
			"test-key",
			undefined,
			undefined,
			undefined,
			makeReplay(),
		);

		expect(result.summary).toContain("Fallback summary");
		expect(completeSimpleMock).toHaveBeenCalledTimes(2);
	});

	it("skips replay when extension context handlers are active", async () => {
		completeSimpleMock.mockResolvedValue(summaryResponse("## Goal\nDefault summary"));

		const result = await compact(
			makePreparation([userMessage("first")], settings),
			createModel(true),
			"test-key",
			undefined,
			undefined,
			undefined,
			makeReplay({ hasTransformingExtensionHandlers: true }),
		);

		expect(result.summary).toContain("Default summary");
		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][1].systemPrompt).toBe(SUMMARIZATION_SYSTEM_PROMPT);
	});

	it("rolls trailing messages back into the kept tail when the replay does not fit", async () => {
		completeSimpleMock.mockResolvedValue(summaryResponse("## Goal\nRolled back summary"));
		// reserveTokens 1000 -> summary budget 800. Window 2000 leaves ~1000
		// tokens for prefix + instruction; five 500-token messages do not fit.
		const messages = Array.from({ length: 5 }, (_, i) => userMessage(`message ${i}: ${"x".repeat(2000)}`));
		const tightSettings: CompactionSettings = { enabled: true, reserveTokens: 1000, keepRecentTokens: 20000 };

		const result = await compact(
			makePreparation(messages, tightSettings),
			createModel(true),
			"test-key",
			undefined,
			undefined,
			undefined,
			makeReplay({ contextWindow: 2000 }),
		);

		expect(result.summary).toContain("Rolled back summary");
		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		// Rolled-back messages join the kept tail: firstKeptEntryId moves to the
		// first rolled-back message (index 1 after dropping four trailing ones;
		// message 0 stays in the replayed prefix).
		expect(result.firstKeptEntryId).toBe("entry-1");
		const replayed = completeSimpleMock.mock.calls[0][1].messages;
		expect(replayed).toHaveLength(2); // one kept prefix message + instruction
		expect(JSON.stringify(replayed[0])).toContain("message 0");
	});

	it("never starts the kept tail at a toolResult when rolling back", async () => {
		completeSimpleMock.mockResolvedValue(summaryResponse("## Goal\nTool tail summary"));
		// Window fits only the user message and the assistant tool call; the
		// tool result and trailing user message roll back. The boundary must
		// snap back to the assistant so the call/result pair stays verbatim.
		const messages: AgentMessage[] = [
			userMessage(`u0: ${"x".repeat(2000)}`),
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "x" } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "reasoning-model",
				usage: {
					input: 10,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			},
			{
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "read",
				content: [{ type: "text", text: "x".repeat(2000) }],
				isError: false,
				timestamp: Date.now(),
			},
			userMessage(`u3: ${"x".repeat(2000)}`),
		];
		const tightSettings: CompactionSettings = { enabled: true, reserveTokens: 1000, keepRecentTokens: 20000 };

		const result = await compact(
			makePreparation(messages, tightSettings),
			createModel(true),
			"test-key",
			undefined,
			undefined,
			undefined,
			makeReplay({ contextWindow: 2000 }),
		);

		expect(result.summary).toContain("Tool tail summary");
		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		// First rolled-back message is the toolResult (index 2); the kept tail
		// starts at the preceding assistant tool call (index 1) instead.
		expect(result.firstKeptEntryId).toBe("entry-1");
		const replayed = completeSimpleMock.mock.calls[0][1].messages;
		expect(replayed).toHaveLength(3); // user + assistant + instruction
	});

	it("falls back when no valid cut point precedes a rolled-back toolResult", async () => {
		completeSimpleMock
			.mockResolvedValueOnce(summaryResponse("## Goal\nReplay summary"))
			.mockResolvedValueOnce(summaryResponse("## Goal\nFallback summary"));
		// Only the first toolResult fits the replay; the boundary walk runs off
		// the front of messagesToSummarize, so the replay is discarded.
		const messages: AgentMessage[] = [
			{
				role: "toolResult",
				toolCallId: "tc0",
				toolName: "read",
				content: [{ type: "text", text: "x".repeat(2000) }],
				isError: false,
				timestamp: Date.now(),
			},
			{
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "read",
				content: [{ type: "text", text: "x".repeat(2000) }],
				isError: false,
				timestamp: Date.now(),
			},
			userMessage(`u2: ${"x".repeat(2000)}`),
		];
		const tightSettings: CompactionSettings = { enabled: true, reserveTokens: 1000, keepRecentTokens: 20000 };

		const result = await compact(
			makePreparation(messages, tightSettings),
			createModel(true),
			"test-key",
			undefined,
			undefined,
			undefined,
			makeReplay({ contextWindow: 2000 }),
		);

		expect(result.summary).toContain("Fallback summary");
		expect(completeSimpleMock).toHaveBeenCalledTimes(2);
		expect(completeSimpleMock.mock.calls[1][1].systemPrompt).toBe(SUMMARIZATION_SYSTEM_PROMPT);
		expect(result.firstKeptEntryId).toBe("kept-entry");
	});

	it("falls back when the replay does not fit even fully rolled back", async () => {
		completeSimpleMock.mockResolvedValue(summaryResponse("## Goal\nFallback summary"));
		const tightSettings: CompactionSettings = { enabled: true, reserveTokens: 1000, keepRecentTokens: 20000 };

		const result = await compact(
			makePreparation([userMessage("first")], tightSettings),
			createModel(true),
			"test-key",
			undefined,
			undefined,
			undefined,
			makeReplay({ contextWindow: 500 }),
		);

		// Summary budget (800) alone exceeds the window, so replay never runs.
		expect(result.summary).toContain("Fallback summary");
		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][1].systemPrompt).toBe(SUMMARIZATION_SYSTEM_PROMPT);
	});

	it("replays the combined discarded range for a split compaction", async () => {
		completeSimpleMock.mockResolvedValue(summaryResponse("## Goal\nSplit summary"));

		const result = await compact(
			makeSplitPreparation(
				[userMessage("history one"), userMessage("history two")],
				[userMessage("split turn request"), userMessage("split turn progress")],
				settings,
			),
			createModel(true),
			"test-key",
			undefined,
			undefined,
			"compaction-session-uuid",
			makeReplay(),
		);

		expect(result.summary).toContain("Split summary");
		expect(result.firstKeptEntryId).toBe("kept-entry");
		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		const [model, context, options] = completeSimpleMock.mock.calls[0];
		expect(model.id).toBe("reasoning-model");
		expect(context.systemPrompt).toBe("REPLAY SYSTEM PROMPT");
		expect(context.tools).toEqual(tools);
		// Complete turns plus the turn prefix, in order, then the instruction.
		expect(context.messages).toHaveLength(5);
		expect(JSON.stringify(context.messages[0])).toContain("history one");
		expect(JSON.stringify(context.messages[1])).toContain("history two");
		expect(JSON.stringify(context.messages[2])).toContain("split turn request");
		expect(JSON.stringify(context.messages[3])).toContain("split turn progress");
		expect(context.messages.at(-1)?.role).toBe("user");
		expect(JSON.stringify(context.messages.at(-1))).toContain("Do not call any tools");
		expect(options).toMatchObject({
			maxTokens: 1600,
			reasoning: "medium",
			apiKey: "test-key",
			sessionId: "compaction-session-uuid",
		});
	});

	it("falls back to a single serialization summary over the combined range when split replay is rejected", async () => {
		completeSimpleMock
			.mockResolvedValueOnce({
				...summaryResponse(""),
				content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "x" } }],
			})
			.mockResolvedValueOnce(summaryResponse("## Goal\nFallback split summary"));

		const result = await compact(
			makeSplitPreparation([userMessage("history one")], [userMessage("split turn request")], settings),
			createModel(true),
			"test-key",
			undefined,
			undefined,
			undefined,
			makeReplay(),
		);

		expect(result.summary).toContain("Fallback split summary");
		expect(result.firstKeptEntryId).toBe("kept-entry");
		// One replay attempt plus exactly one fallback, not two summaries.
		expect(completeSimpleMock).toHaveBeenCalledTimes(2);
		const fallbackContext = completeSimpleMock.mock.calls[1][1];
		expect(fallbackContext.systemPrompt).toBe(SUMMARIZATION_SYSTEM_PROMPT);
		expect(JSON.stringify(fallbackContext.messages)).toContain("history one");
		expect(JSON.stringify(fallbackContext.messages)).toContain("split turn request");
	});

	it("discards split replay when rollback runs off the front of the discarded range", async () => {
		completeSimpleMock
			.mockResolvedValueOnce(summaryResponse("## Goal\nReplay summary"))
			.mockResolvedValueOnce(summaryResponse("## Goal\nFallback summary"));
		// Window fits only the first tool result; the boundary walk runs off
		// the front of the combined range, so the replay is discarded.
		const tightSettings: CompactionSettings = { enabled: true, reserveTokens: 1000, keepRecentTokens: 20000 };

		const result = await compact(
			makeSplitPreparation(
				[toolResultMessage("tc0", "x".repeat(2000)), toolResultMessage("tc1", "x".repeat(2000))],
				[userMessage(`prefix: ${"x".repeat(2000)}`)],
				tightSettings,
			),
			createModel(true),
			"test-key",
			undefined,
			undefined,
			undefined,
			makeReplay({ contextWindow: 2000 }),
		);

		expect(result.summary).toContain("Fallback summary");
		expect(completeSimpleMock).toHaveBeenCalledTimes(2);
		expect(completeSimpleMock.mock.calls[1][1].systemPrompt).toBe(SUMMARIZATION_SYSTEM_PROMPT);
		expect(result.firstKeptEntryId).toBe("kept-entry");
	});

	it("rolls split replay back into the turn prefix, moving firstKeptEntryId there", async () => {
		completeSimpleMock.mockResolvedValue(summaryResponse("## Goal\nRolled into prefix summary"));
		// Window 2500 fits two 500-token messages plus instruction and summary
		// budget, so the two trailing turn-prefix messages roll back.
		const tightSettings: CompactionSettings = { enabled: true, reserveTokens: 1000, keepRecentTokens: 20000 };

		const result = await compact(
			makeSplitPreparation(
				[userMessage(`history: ${"x".repeat(2000)}`)],
				[
					userMessage(`prefix 0: ${"x".repeat(2000)}`),
					userMessage(`prefix 1: ${"x".repeat(2000)}`),
					userMessage(`prefix 2: ${"x".repeat(2000)}`),
				],
				tightSettings,
			),
			createModel(true),
			"test-key",
			undefined,
			undefined,
			undefined,
			makeReplay({ contextWindow: 2500 }),
		);

		expect(result.summary).toContain("Rolled into prefix summary");
		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(result.firstKeptEntryId).toBe("prefix-1");
		const replayed = completeSimpleMock.mock.calls[0][1].messages;
		expect(replayed).toHaveLength(3); // history + prefix 0 + instruction
		expect(JSON.stringify(replayed[0])).toContain("history");
		expect(JSON.stringify(replayed[1])).toContain("prefix 0");
	});
});
