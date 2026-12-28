import type { AgentMessage } from "@dreb/agent-core";
import type { AssistantMessage, Usage } from "@dreb/ai";
import { findModel } from "@dreb/ai";
import { readFileSync } from "fs";
import { join } from "path";
import { beforeEach, describe, expect, it } from "vitest";
import {
	type CompactionSettings,
	calculateContextTokens,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	estimateContextTokens,
	findCutPoint,
	getLastAssistantUsage,
	prepareCompaction,
	shouldCompact,
} from "../src/core/compaction/index.js";
import { createCompactionSummaryMessage } from "../src/core/messages.js";
import {
	buildSessionContext,
	type CompactionEntry,
	type ModelChangeEntry,
	migrateSessionEntries,
	parseSessionEntries,
	type SessionEntry,
	type SessionMessageEntry,
	type ThinkingLevelChangeEntry,
} from "../src/core/session-manager.js";
import { isLiveApiEnabled } from "./live-api.js";

// ============================================================================
// Test fixtures
// ============================================================================

function loadLargeSessionEntries(): SessionEntry[] {
	const sessionPath = join(__dirname, "fixtures/large-session.jsonl");
	const content = readFileSync(sessionPath, "utf-8");
	const entries = parseSessionEntries(content);
	migrateSessionEntries(entries); // Add id/parentId for v1 fixtures
	return entries.filter((e): e is SessionEntry => e.type !== "session");
}

function createMockUsage(input: number, output: number, cacheRead = 0, cacheWrite = 0): Usage {
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createUserMessage(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

function createAssistantMessage(text: string, usage?: Usage): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		usage: usage || createMockUsage(100, 50),
		stopReason: "stop",
		timestamp: Date.now(),
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
	};
}

let entryCounter = 0;
let lastId: string | null = null;

function resetEntryCounter() {
	entryCounter = 0;
	lastId = null;
}

// Reset counter before each test to get predictable IDs
beforeEach(() => {
	resetEntryCounter();
});

function createMessageEntry(message: AgentMessage): SessionMessageEntry {
	const id = `test-id-${entryCounter++}`;
	const entry: SessionMessageEntry = {
		type: "message",
		id,
		parentId: lastId,
		timestamp: new Date().toISOString(),
		message,
	};
	lastId = id;
	return entry;
}

function createCompactionEntry(summary: string, firstKeptEntryId: string): CompactionEntry {
	const id = `test-id-${entryCounter++}`;
	const entry: CompactionEntry = {
		type: "compaction",
		id,
		parentId: lastId,
		timestamp: new Date().toISOString(),
		summary,
		firstKeptEntryId,
		tokensBefore: 10000,
	};
	lastId = id;
	return entry;
}

function createModelChangeEntry(provider: string, modelId: string): ModelChangeEntry {
	const id = `test-id-${entryCounter++}`;
	const entry: ModelChangeEntry = {
		type: "model_change",
		id,
		parentId: lastId,
		timestamp: new Date().toISOString(),
		provider,
		modelId,
	};
	lastId = id;
	return entry;
}

function createThinkingLevelEntry(thinkingLevel: string): ThinkingLevelChangeEntry {
	const id = `test-id-${entryCounter++}`;
	const entry: ThinkingLevelChangeEntry = {
		type: "thinking_level_change",
		id,
		parentId: lastId,
		timestamp: new Date().toISOString(),
		thinkingLevel,
	};
	lastId = id;
	return entry;
}

// ============================================================================
// Unit tests
// ============================================================================

describe("Token calculation", () => {
	it("should calculate total context tokens from usage", () => {
		const usage = createMockUsage(1000, 500, 200, 100);
		expect(calculateContextTokens(usage)).toBe(1800);
	});

	it("should handle zero values", () => {
		const usage = createMockUsage(0, 0, 0, 0);
		expect(calculateContextTokens(usage)).toBe(0);
	});
});

describe("getLastAssistantUsage", () => {
	it("should find the last non-aborted assistant message usage", () => {
		const entries: SessionEntry[] = [
			createMessageEntry(createUserMessage("Hello")),
			createMessageEntry(createAssistantMessage("Hi", createMockUsage(100, 50))),
			createMessageEntry(createUserMessage("How are you?")),
			createMessageEntry(createAssistantMessage("Good", createMockUsage(200, 100))),
		];

		const usage = getLastAssistantUsage(entries);
		expect(usage).not.toBeNull();
		expect(usage!.input).toBe(200);
	});

	it("should skip aborted messages", () => {
		const abortedMsg: AssistantMessage = {
			...createAssistantMessage("Aborted", createMockUsage(300, 150)),
			stopReason: "aborted",
		};

		const entries: SessionEntry[] = [
			createMessageEntry(createUserMessage("Hello")),
			createMessageEntry(createAssistantMessage("Hi", createMockUsage(100, 50))),
			createMessageEntry(createUserMessage("How are you?")),
			createMessageEntry(abortedMsg),
		];

		const usage = getLastAssistantUsage(entries);
		expect(usage).not.toBeNull();
		expect(usage!.input).toBe(100);
	});

	it("should return undefined if no assistant messages", () => {
		const entries: SessionEntry[] = [createMessageEntry(createUserMessage("Hello"))];
		expect(getLastAssistantUsage(entries)).toBeUndefined();
	});
});

describe("shouldCompact", () => {
	it("should return true when context exceeds threshold", () => {
		const settings: CompactionSettings = {
			enabled: true,
			reserveTokens: 10000,
			keepRecentTokens: 20000,
		};

		expect(shouldCompact(95000, 100000, settings)).toBe(true);
		expect(shouldCompact(89000, 100000, settings)).toBe(false);
	});

	it("does not compact at half-context merely because a model may allow a large response", () => {
		const settings: CompactionSettings = {
			enabled: true,
			reserveTokens: 16384,
			keepRecentTokens: 20000,
		};

		expect(shouldCompact(64000, 128000, settings)).toBe(false);
	});

	it("should return false when disabled", () => {
		const settings: CompactionSettings = {
			enabled: false,
			reserveTokens: 10000,
			keepRecentTokens: 20000,
		};

		expect(shouldCompact(95000, 100000, settings)).toBe(false);
	});
});

describe("findCutPoint", () => {
	it("should find cut point based on actual token differences", () => {
		// Create entries with cumulative token counts
		const entries: SessionEntry[] = [];
		for (let i = 0; i < 10; i++) {
			entries.push(createMessageEntry(createUserMessage(`User ${i}`)));
			entries.push(
				createMessageEntry(createAssistantMessage(`Assistant ${i}`, createMockUsage(0, 100, (i + 1) * 1000, 0))),
			);
		}

		// 20 entries, last assistant has 10000 tokens
		// keepRecentTokens = 2500: keep entries where diff < 2500
		const result = findCutPoint(entries, 0, entries.length, 2500);

		// Should cut at a valid cut point (user or assistant message)
		expect(entries[result.firstKeptEntryIndex].type).toBe("message");
		const role = (entries[result.firstKeptEntryIndex] as SessionMessageEntry).message.role;
		expect(role === "user" || role === "assistant").toBe(true);
	});

	it("should return startIndex if no valid cut points in range", () => {
		const entries: SessionEntry[] = [createMessageEntry(createAssistantMessage("a"))];
		const result = findCutPoint(entries, 0, entries.length, 1000);
		expect(result.firstKeptEntryIndex).toBe(0);
	});

	it("should keep everything if all messages fit within budget", () => {
		const entries: SessionEntry[] = [
			createMessageEntry(createUserMessage("1")),
			createMessageEntry(createAssistantMessage("a", createMockUsage(0, 50, 500, 0))),
			createMessageEntry(createUserMessage("2")),
			createMessageEntry(createAssistantMessage("b", createMockUsage(0, 50, 1000, 0))),
		];

		const result = findCutPoint(entries, 0, entries.length, 50000);
		expect(result.firstKeptEntryIndex).toBe(0);
	});

	it("should indicate split turn when cutting at assistant message", () => {
		// Create a scenario where we cut at an assistant message mid-turn
		const entries: SessionEntry[] = [
			createMessageEntry(createUserMessage("Turn 1")),
			createMessageEntry(createAssistantMessage("A1", createMockUsage(0, 100, 1000, 0))),
			createMessageEntry(createUserMessage("Turn 2")), // index 2
			createMessageEntry(createAssistantMessage("A2-1", createMockUsage(0, 100, 5000, 0))), // index 3
			createMessageEntry(createAssistantMessage("A2-2", createMockUsage(0, 100, 8000, 0))), // index 4
			createMessageEntry(createAssistantMessage("A2-3", createMockUsage(0, 100, 10000, 0))), // index 5
		];

		// With keepRecentTokens = 3000, should cut somewhere in Turn 2
		const result = findCutPoint(entries, 0, entries.length, 3000);

		// If cut at assistant message (not user), should indicate split turn
		const cutEntry = entries[result.firstKeptEntryIndex] as SessionMessageEntry;
		if (cutEntry.message.role === "assistant") {
			expect(result.isSplitTurn).toBe(true);
			expect(result.turnStartIndex).toBe(2); // Turn 2 starts at index 2
		}
	});
});

describe("prepareCompaction — conversation range", () => {
	// 4000 chars estimate to exactly 1000 tokens, so cut positions are exact.
	const LONG = "x".repeat(4000);

	// Assistants without usage make estimateContextTokens fall back to pure
	// per-message estimation, keeping tokensBefore assertions content-sensitive.
	function bareAssistantMessage(text: string): AssistantMessage {
		return {
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			timestamp: Date.now(),
		} as AssistantMessage;
	}

	// Tool results with text content, sized like LONG for exact cut positions.
	function toolResultMessage(text: string): AgentMessage {
		return {
			role: "toolResult",
			toolCallId: "tc-1",
			toolName: "read",
			content: [{ type: "text", text }],
			isError: false,
			timestamp: Date.now(),
		};
	}

	it("first compaction summarizes from the start of the conversation", () => {
		const u1 = createMessageEntry(createUserMessage(LONG));
		const a1 = createMessageEntry(bareAssistantMessage(LONG));
		const u2 = createMessageEntry(createUserMessage(LONG));
		const a2 = createMessageEntry(bareAssistantMessage(LONG));
		const settings: CompactionSettings = { enabled: true, reserveTokens: 2048, keepRecentTokens: 2000 };

		const preparation = prepareCompaction([u1, a1, u2, a2], settings);

		expect(preparation).toBeDefined();
		expect(preparation!.messagesToSummarize).toHaveLength(2);
		expect(preparation!.summarizeEntryIds).toEqual([u1.id, a1.id]);
		expect(preparation!.previousSummary).toBeUndefined();
		expect(preparation!.previousSummaryMessage).toBeUndefined();
		expect(preparation!.firstKeptEntryId).toBe(u2.id);
		expect(preparation!.tokensBefore).toBe(
			estimateContextTokens([u1.message, a1.message, u2.message, a2.message]).tokens,
		);
	});

	it("iterative compaction re-summarizes the previous kept tail and anchors the prefix", () => {
		const u1 = createMessageEntry(createUserMessage(LONG));
		const a1 = createMessageEntry(bareAssistantMessage(LONG));
		const u2 = createMessageEntry(createUserMessage(LONG));
		const a2 = createMessageEntry(bareAssistantMessage(LONG));
		// Previous compaction kept from u2 onward.
		const compaction = createCompactionEntry("PREV SUMMARY", u2.id);
		const u3 = createMessageEntry(createUserMessage(LONG));
		const a3 = createMessageEntry(bareAssistantMessage(LONG));
		const u4 = createMessageEntry(createUserMessage(LONG));
		const a4 = createMessageEntry(bareAssistantMessage(LONG));
		// keepRecentTokens 4000 keeps u3..a4; the cut lands on u3 (a user
		// message), so everything from the previous kept boundary (u2) up to
		// the cut is summarized — the old kept tail included.
		const settings: CompactionSettings = { enabled: true, reserveTokens: 2048, keepRecentTokens: 4000 };

		const preparation = prepareCompaction([u1, a1, u2, a2, compaction, u3, a3, u4, a4], settings);

		expect(preparation).toBeDefined();
		// The old kept tail (u2, a2) is re-summarized; the compaction entry
		// itself is skipped (its summary message is the anchor, not a range
		// member).
		expect(preparation!.summarizeEntryIds).toEqual([u2.id, a2.id]);
		expect(preparation!.messagesToSummarize).toHaveLength(2);
		expect(preparation!.previousSummary).toBe("PREV SUMMARY");
		expect(preparation!.previousSummaryMessage?.role).toBe("compactionSummary");
		expect((preparation!.previousSummaryMessage as { summary: string }).summary).toBe("PREV SUMMARY");
		expect(preparation!.firstKeptEntryId).toBe(u3.id);

		const anchor = createCompactionSummaryMessage("PREV SUMMARY", 10000, compaction.timestamp);
		expect(preparation!.previousSummaryMessage).toEqual(anchor);
		// tokensBefore covers the whole live context: anchor + kept tail + new.
		expect(preparation!.tokensBefore).toBe(
			estimateContextTokens([anchor, u2.message, a2.message, u3.message, a3.message, u4.message, a4.message]).tokens,
		);
	});

	it("split turn spanning a compaction entry keeps the entry out of the turn prefix", () => {
		// Mid-turn shape: a compaction (kept from uPrev) sits inside the turn
		// after its tool result, and the turn continues after the entry. The cut
		// lands on a1 in the continuation, splitting the turn across the
		// compaction entry.
		const uPrev = createMessageEntry(createUserMessage(LONG));
		const aPrev = createMessageEntry(bareAssistantMessage(LONG));
		const u0 = createMessageEntry(createUserMessage(LONG));
		const a0 = createMessageEntry(bareAssistantMessage(LONG));
		const tr0 = createMessageEntry(toolResultMessage(LONG));
		const compaction = createCompactionEntry("PREV SUMMARY", uPrev.id);
		const a1 = createMessageEntry(bareAssistantMessage(LONG));
		const tr1 = createMessageEntry(toolResultMessage(LONG));
		const u1 = createMessageEntry(createUserMessage(LONG));
		const a2 = createMessageEntry(bareAssistantMessage(LONG));
		// keepRecentTokens 4500: the backward walk (1000-token messages; the
		// compaction entry is not a message and adds nothing) stops at tr0, and
		// the nearest valid cut point at or after it is a1 in the continuation.
		const settings: CompactionSettings = { enabled: true, reserveTokens: 2048, keepRecentTokens: 4500 };

		const preparation = prepareCompaction([uPrev, aPrev, u0, a0, tr0, compaction, a1, tr1, u1, a2], settings);

		expect(preparation).toBeDefined();
		expect(preparation!.isSplitTurn).toBe(true);
		expect(preparation!.summarizeEntryIds).toEqual([uPrev.id, aPrev.id]);
		expect(preparation!.firstKeptEntryId).toBe(a1.id);
		// The turn prefix spans the compaction entry, but the entry itself must
		// stay out: its summary message is the replay anchor, and a copy in the
		// discarded range would duplicate the summary and diverge the replayed
		// prefix from the live request at the entry's position.
		expect(preparation!.turnPrefixEntryIds).toEqual([u0.id, a0.id, tr0.id]);
		expect(preparation!.turnPrefixMessages).toHaveLength(3);
		expect(preparation!.turnPrefixMessages.some((m) => m.role === "compactionSummary")).toBe(false);
		// The summary still rides along as the anchor, not as a range member.
		expect(preparation!.previousSummary).toBe("PREV SUMMARY");
		const anchor = createCompactionSummaryMessage("PREV SUMMARY", 10000, compaction.timestamp);
		expect(preparation!.previousSummaryMessage).toEqual(anchor);
		// tokensBefore covers the whole live context: anchor + kept tail + new.
		expect(preparation!.tokensBefore).toBe(
			estimateContextTokens([
				anchor,
				uPrev.message,
				aPrev.message,
				u0.message,
				a0.message,
				tr0.message,
				a1.message,
				tr1.message,
				u1.message,
				a2.message,
			]).tokens,
		);
	});
});

describe("buildSessionContext", () => {
	it("should load all messages when no compaction", () => {
		const entries: SessionEntry[] = [
			createMessageEntry(createUserMessage("1")),
			createMessageEntry(createAssistantMessage("a")),
			createMessageEntry(createUserMessage("2")),
			createMessageEntry(createAssistantMessage("b")),
		];

		const loaded = buildSessionContext(entries);
		expect(loaded.messages.length).toBe(4);
		expect(loaded.thinkingLevel).toBe("off");
		expect(loaded.model).toEqual({ provider: "anthropic", modelId: "claude-sonnet-4-5" });
	});

	it("should handle single compaction", () => {
		// IDs: u1=test-id-0, a1=test-id-1, u2=test-id-2, a2=test-id-3, compaction=test-id-4, u3=test-id-5, a3=test-id-6
		const u1 = createMessageEntry(createUserMessage("1"));
		const a1 = createMessageEntry(createAssistantMessage("a"));
		const u2 = createMessageEntry(createUserMessage("2"));
		const a2 = createMessageEntry(createAssistantMessage("b"));
		const compaction = createCompactionEntry("Summary of 1,a,2,b", u2.id); // keep from u2 onwards
		const u3 = createMessageEntry(createUserMessage("3"));
		const a3 = createMessageEntry(createAssistantMessage("c"));

		const entries: SessionEntry[] = [u1, a1, u2, a2, compaction, u3, a3];

		const loaded = buildSessionContext(entries);
		// summary + kept (u2, a2) + after (u3, a3) = 5
		expect(loaded.messages.length).toBe(5);
		expect(loaded.messages[0].role).toBe("compactionSummary");
		expect((loaded.messages[0] as any).summary).toContain("Summary of 1,a,2,b");
	});

	it("should handle multiple compactions (only latest matters)", () => {
		// First batch
		const u1 = createMessageEntry(createUserMessage("1"));
		const a1 = createMessageEntry(createAssistantMessage("a"));
		const compact1 = createCompactionEntry("First summary", u1.id);
		// Second batch
		const u2 = createMessageEntry(createUserMessage("2"));
		const b = createMessageEntry(createAssistantMessage("b"));
		const u3 = createMessageEntry(createUserMessage("3"));
		const c = createMessageEntry(createAssistantMessage("c"));
		const compact2 = createCompactionEntry("Second summary", u3.id); // keep from u3 onwards
		// After second compaction
		const u4 = createMessageEntry(createUserMessage("4"));
		const d = createMessageEntry(createAssistantMessage("d"));

		const entries: SessionEntry[] = [u1, a1, compact1, u2, b, u3, c, compact2, u4, d];

		const loaded = buildSessionContext(entries);
		// summary + kept from u3 (u3, c) + after (u4, d) = 5
		expect(loaded.messages.length).toBe(5);
		expect((loaded.messages[0] as any).summary).toContain("Second summary");
	});

	it("should keep all messages when firstKeptEntryId is first entry", () => {
		const u1 = createMessageEntry(createUserMessage("1"));
		const a1 = createMessageEntry(createAssistantMessage("a"));
		const compact1 = createCompactionEntry("First summary", u1.id); // keep from first entry
		const u2 = createMessageEntry(createUserMessage("2"));
		const b = createMessageEntry(createAssistantMessage("b"));

		const entries: SessionEntry[] = [u1, a1, compact1, u2, b];

		const loaded = buildSessionContext(entries);
		// summary + all messages (u1, a1, u2, b) = 5
		expect(loaded.messages.length).toBe(5);
	});

	it("should track model and thinking level changes", () => {
		const entries: SessionEntry[] = [
			createMessageEntry(createUserMessage("1")),
			createModelChangeEntry("openai", "gpt-4"),
			createMessageEntry(createAssistantMessage("a")),
			createThinkingLevelEntry("high"),
		];

		const loaded = buildSessionContext(entries);
		// model_change is later overwritten by assistant message's model info
		expect(loaded.model).toEqual({ provider: "anthropic", modelId: "claude-sonnet-4-5" });
		expect(loaded.thinkingLevel).toBe("high");
	});
});

// ============================================================================
// Integration tests with real session data
// ============================================================================

describe("Large session fixture", () => {
	it("should parse the large session", () => {
		const entries = loadLargeSessionEntries();
		expect(entries.length).toBeGreaterThan(100);

		const messageCount = entries.filter((e) => e.type === "message").length;
		expect(messageCount).toBeGreaterThan(100);
	});

	it("should find cut point in large session", () => {
		const entries = loadLargeSessionEntries();
		const result = findCutPoint(entries, 0, entries.length, DEFAULT_COMPACTION_SETTINGS.keepRecentTokens);

		// Cut point should be at a message entry (user or assistant)
		expect(entries[result.firstKeptEntryIndex].type).toBe("message");
		const role = (entries[result.firstKeptEntryIndex] as SessionMessageEntry).message.role;
		expect(role === "user" || role === "assistant").toBe(true);
	});

	it("should load session correctly", () => {
		const entries = loadLargeSessionEntries();
		const loaded = buildSessionContext(entries);

		expect(loaded.messages.length).toBeGreaterThan(100);
		expect(loaded.model).not.toBeNull();
	});
});

// ============================================================================
// LLM integration tests (skipped without API key)
// ============================================================================

describe.skipIf(!isLiveApiEnabled() || (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_OAUTH_TOKEN))(
	"LLM summarization",
	() => {
		const apiKey = process.env.ANTHROPIC_OAUTH_TOKEN || process.env.ANTHROPIC_API_KEY!;

		it("should generate a compaction result for the large session", async () => {
			const entries = loadLargeSessionEntries();
			const model = findModel("anthropic", "sonnet")!;

			const preparation = prepareCompaction(entries, DEFAULT_COMPACTION_SETTINGS);
			expect(preparation).toBeDefined();

			const compactionResult = await compact(preparation!, model, apiKey);

			expect(compactionResult.summary.length).toBeGreaterThan(100);
			expect(compactionResult.firstKeptEntryId).toBeTruthy();
			expect(compactionResult.tokensBefore).toBeGreaterThan(0);

			console.log("Summary length:", compactionResult.summary.length);
			console.log("First kept entry ID:", compactionResult.firstKeptEntryId);
			console.log("Tokens before:", compactionResult.tokensBefore);
			console.log("\n--- SUMMARY ---\n");
			console.log(compactionResult.summary);
		}, 60000);

		it("should produce valid session after compaction", async () => {
			const entries = loadLargeSessionEntries();
			const loaded = buildSessionContext(entries);
			const model = findModel("anthropic", "sonnet")!;

			const preparation = prepareCompaction(entries, DEFAULT_COMPACTION_SETTINGS);
			expect(preparation).toBeDefined();

			const compactionResult = await compact(preparation!, model, apiKey);

			// Simulate appending compaction to entries by creating a proper entry
			const lastEntry = entries[entries.length - 1];
			const parentId = lastEntry.id;
			const compactionEntry: CompactionEntry = {
				type: "compaction",
				id: "compaction-test-id",
				parentId,
				timestamp: new Date().toISOString(),
				...compactionResult,
			};
			const newEntries = [...entries, compactionEntry];
			const reloaded = buildSessionContext(newEntries);

			// Should have summary + kept messages
			expect(reloaded.messages.length).toBeLessThan(loaded.messages.length);
			expect(reloaded.messages[0].role).toBe("compactionSummary");
			expect((reloaded.messages[0] as any).summary).toContain(compactionResult.summary);

			console.log("Original messages:", loaded.messages.length);
			console.log("After compaction:", reloaded.messages.length);
		}, 60000);
	},
);
