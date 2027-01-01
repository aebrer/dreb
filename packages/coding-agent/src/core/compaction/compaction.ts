/**
 * Context compaction for long sessions.
 *
 * Pure functions for compaction logic. The session manager handles I/O,
 * and after compaction the session is reloaded.
 */

import type { AgentMessage, ThinkingLevel } from "@dreb/agent-core";
import type { AssistantMessage, Model, Tool, Usage } from "@dreb/ai";
import { completeSimple } from "@dreb/ai";
import {
	convertToLlm,
	convertToLlmWithBlockImages,
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
} from "../messages.js";
import type { CompactionEntry, SessionEntry } from "../session-manager.js";
import {
	computeFileLists,
	createFileOps,
	extractFileOpsFromMessage,
	type FileOperations,
	formatFileOperations,
	SUMMARIZATION_SYSTEM_PROMPT,
	serializeConversation,
} from "./utils.js";

// ============================================================================
// File Operation Tracking
// ============================================================================

/** Details stored in CompactionEntry.details for file tracking */
export interface CompactionDetails {
	readFiles: string[];
	modifiedFiles: string[];
	/** Usage from the summary LLM request, so cache hits and misses are
	 * inspectable after the fact in the session log. */
	summaryUsage?: Usage;
	/** Which summary path produced the summary. */
	summaryPath?: "replay" | "serialization";
	/** Why replay did not produce the summary, when it did not. */
	fallbackReason?: string;
}

/**
 * Extract file operations from messages and previous compaction entries.
 */
function extractFileOperations(
	messages: AgentMessage[],
	entries: SessionEntry[],
	prevCompactionIndex: number,
): FileOperations {
	const fileOps = createFileOps();

	// Collect from previous compaction's details (if dreb-generated)
	if (prevCompactionIndex >= 0) {
		const prevCompaction = entries[prevCompactionIndex] as CompactionEntry;
		if (!prevCompaction.fromHook && prevCompaction.details) {
			// fromHook field kept for session file compatibility
			const details = prevCompaction.details as CompactionDetails;
			if (Array.isArray(details.readFiles)) {
				for (const f of details.readFiles) fileOps.read.add(f);
			}
			if (Array.isArray(details.modifiedFiles)) {
				for (const f of details.modifiedFiles) fileOps.edited.add(f);
			}
		}
	}

	// Extract from tool calls in messages
	for (const msg of messages) {
		extractFileOpsFromMessage(msg, fileOps);
	}

	return fileOps;
}

// ============================================================================
// Message Extraction
// ============================================================================

/**
 * Extract AgentMessage from an entry if it produces one.
 * Returns undefined for entries that don't contribute to LLM context.
 */
function getMessageFromEntry(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") {
		return entry.message;
	}
	if (entry.type === "custom_message") {
		return createCustomMessage(entry.customType, entry.content, entry.display, entry.details, entry.timestamp);
	}
	if (entry.type === "branch_summary") {
		return createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp);
	}
	if (entry.type === "compaction") {
		return createCompactionSummaryMessage(
			entry.summary,
			entry.tokensBefore,
			entry.timestamp,
			compactionCacheHitRate(entry.details),
		);
	}
	return undefined;
}

/** Result from compact() - SessionManager adds uuid/parentUuid when saving */
export interface CompactionResult<T = unknown> {
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	/** Usage from the summary LLM request. Undefined only when an extension
	 * provided the compaction content and no summary request ran. */
	usage?: Usage;
	/** Which summary path produced the summary. */
	summaryPath?: "replay" | "serialization";
	/** Why replay did not produce the summary, when it did not. */
	fallbackReason?: string;
	/** Extension-specific data (e.g., ArtifactIndex, version markers for structured compaction) */
	details?: T;
	/** Cache hit rate of the summary request. Undefined when no summary
	 * request ran (extension-provided compaction). */
	cacheHitRate?: number;
}

/**
 * Cache hit rate of a summary request: cacheRead / (cacheRead + input).
 * Both zero yields 0 — nothing was read, so nothing was reused.
 */
export function computeCacheHitRate(usage: Usage | undefined): number {
	if (!usage) return 0;
	const denominator = usage.cacheRead + usage.input;
	return denominator > 0 ? usage.cacheRead / denominator : 0;
}

/** Above this cache hit rate a compaction counts as "fast" (strictly above). */
export const FAST_COMPACTION_HIT_RATE = 0.9;

/** True when the summary request's cache hit rate is strictly above 90%. */
export function isFastCompaction(usage: Usage | undefined): boolean {
	return computeCacheHitRate(usage) > FAST_COMPACTION_HIT_RATE;
}

/**
 * Cache hit rate from a persisted compaction entry's `details`, or undefined
 * when the entry carries no summary usage (no summary request ran, or the
 * entry predates usage recording). Distinguishes "no request" from a cold miss.
 */
export function compactionCacheHitRate(details: unknown): number | undefined {
	const summaryUsage = (details as CompactionDetails | undefined)?.summaryUsage;
	return summaryUsage ? computeCacheHitRate(summaryUsage) : undefined;
}

// ============================================================================
// Types
// ============================================================================

export interface CompactionSettings {
	enabled: boolean;
	reserveTokens: number;
	keepRecentTokens: number;
}

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
	enabled: true,
	reserveTokens: 16384,
	keepRecentTokens: 20000,
};

// ============================================================================
// Token calculation
// ============================================================================

/**
 * Calculate total context tokens from usage.
 * Uses the native totalTokens field when available, falls back to computing from components.
 */
export function calculateContextTokens(usage: Usage): number {
	return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/**
 * Get usage from an assistant message if available.
 * Skips aborted and error messages as they don't have valid usage data.
 */
function getAssistantUsage(msg: AgentMessage): Usage | undefined {
	if (msg.role === "assistant" && "usage" in msg) {
		const assistantMsg = msg as AssistantMessage;
		if (assistantMsg.stopReason !== "aborted" && assistantMsg.stopReason !== "error" && assistantMsg.usage) {
			return assistantMsg.usage;
		}
	}
	return undefined;
}

/**
 * Find the last non-aborted assistant message usage from session entries.
 */
export function getLastAssistantUsage(entries: SessionEntry[]): Usage | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "message") {
			const usage = getAssistantUsage(entry.message);
			if (usage) return usage;
		}
	}
	return undefined;
}

export interface ContextUsageEstimate {
	tokens: number;
	usageTokens: number;
	trailingTokens: number;
	lastUsageIndex: number | null;
}

function getLastAssistantUsageInfo(messages: AgentMessage[]): { usage: Usage; index: number } | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const usage = getAssistantUsage(messages[i]);
		if (usage) return { usage, index: i };
	}
	return undefined;
}

/**
 * Estimate context tokens from messages, using the last assistant usage when available.
 * If there are messages after the last usage, estimate their tokens with estimateTokens.
 */
export function estimateContextTokens(messages: AgentMessage[]): ContextUsageEstimate {
	const usageInfo = getLastAssistantUsageInfo(messages);

	if (!usageInfo) {
		let estimated = 0;
		for (const message of messages) {
			estimated += estimateTokens(message);
		}
		return {
			tokens: estimated,
			usageTokens: 0,
			trailingTokens: estimated,
			lastUsageIndex: null,
		};
	}

	const usageTokens = calculateContextTokens(usageInfo.usage);
	let trailingTokens = 0;
	for (let i = usageInfo.index + 1; i < messages.length; i++) {
		trailingTokens += estimateTokens(messages[i]);
	}

	return {
		tokens: usageTokens + trailingTokens,
		usageTokens,
		trailingTokens,
		lastUsageIndex: usageInfo.index,
	};
}

/**
 * Check if compaction should trigger based on context usage.
 */
export function shouldCompact(contextTokens: number, contextWindow: number, settings: CompactionSettings): boolean {
	if (!settings.enabled) return false;
	return contextTokens > contextWindow - settings.reserveTokens;
}

// ============================================================================
// Cut point detection
// ============================================================================

/**
 * Estimate token count for a message using chars/4 heuristic.
 * This is conservative (overestimates tokens).
 */
export function estimateTokens(message: AgentMessage): number {
	let chars = 0;

	switch (message.role) {
		case "user": {
			const content = (message as { content: string | Array<{ type: string; text?: string }> }).content;
			if (typeof content === "string") {
				chars = content.length;
			} else if (Array.isArray(content)) {
				for (const block of content) {
					if (block.type === "text" && block.text) {
						chars += block.text.length;
					}
				}
			}
			return Math.ceil(chars / 4);
		}
		case "assistant": {
			const assistant = message as AssistantMessage;
			for (const block of assistant.content) {
				if (block.type === "text") {
					chars += block.text.length;
				} else if (block.type === "thinking") {
					chars += block.thinking.length;
				} else if (block.type === "toolCall") {
					chars += block.name.length + JSON.stringify(block.arguments).length;
				}
			}
			return Math.ceil(chars / 4);
		}
		case "custom":
		case "toolResult": {
			if (typeof message.content === "string") {
				chars = message.content.length;
			} else {
				for (const block of message.content) {
					if (block.type === "text" && block.text) {
						chars += block.text.length;
					}
					if (block.type === "image") {
						chars += 4800; // Estimate images as 4000 chars, or 1200 tokens
					}
				}
			}
			return Math.ceil(chars / 4);
		}
		case "bashExecution": {
			chars = message.command.length + message.output.length;
			return Math.ceil(chars / 4);
		}
		case "branchSummary":
		case "compactionSummary": {
			chars = message.summary.length;
			return Math.ceil(chars / 4);
		}
	}

	return 0;
}

/**
 * Find valid cut points: indices of user, assistant, custom, or bashExecution messages.
 * Never cut at tool results (they must follow their tool call).
 * When we cut at an assistant message with tool calls, its tool results follow it
 * and will be kept.
 * BashExecutionMessage is treated like a user message (user-initiated context).
 */
function findValidCutPoints(entries: SessionEntry[], startIndex: number, endIndex: number): number[] {
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const entry = entries[i];
		switch (entry.type) {
			case "message": {
				const role = entry.message.role;
				switch (role) {
					case "bashExecution":
					case "custom":
					case "branchSummary":
					case "compactionSummary":
					case "user":
					case "assistant":
						cutPoints.push(i);
						break;
					case "toolResult":
						break;
				}
				break;
			}
			case "thinking_level_change":
			case "model_change":
			case "compaction":
			case "branch_summary":
			case "custom":
			case "custom_message":
			case "label":
			case "session_info":
				break;
		}

		// branch_summary and custom_message are user-role messages, valid cut points
		if (entry.type === "branch_summary" || entry.type === "custom_message") {
			cutPoints.push(i);
		}
	}
	return cutPoints;
}

/**
 * Find the user message (or bashExecution) that starts the turn containing the given entry index.
 * Returns -1 if no turn start found before the index.
 * BashExecutionMessage is treated like a user message for turn boundaries.
 */
export function findTurnStartIndex(entries: SessionEntry[], entryIndex: number, startIndex: number): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		const entry = entries[i];
		// branch_summary and custom_message are user-role messages, can start a turn
		if (entry.type === "branch_summary" || entry.type === "custom_message") {
			return i;
		}
		if (entry.type === "message") {
			const role = entry.message.role;
			if (role === "user" || role === "bashExecution") {
				return i;
			}
		}
	}
	return -1;
}

export interface CutPointResult {
	/** Index of first entry to keep */
	firstKeptEntryIndex: number;
	/** Index of user message that starts the turn being split, or -1 if not splitting */
	turnStartIndex: number;
	/** Whether this cut splits a turn (cut point is not a user message) */
	isSplitTurn: boolean;
}

/**
 * Find the cut point in session entries that keeps approximately `keepRecentTokens`.
 *
 * Algorithm: Walk backwards from newest, accumulating estimated message sizes.
 * Stop when we've accumulated >= keepRecentTokens. Cut at that point.
 *
 * Can cut at user OR assistant messages (never tool results). When cutting at an
 * assistant message with tool calls, its tool results come after and will be kept.
 *
 * Returns CutPointResult with:
 * - firstKeptEntryIndex: the entry index to start keeping from
 * - turnStartIndex: if cutting mid-turn, the user message that started that turn
 * - isSplitTurn: whether we're cutting in the middle of a turn
 *
 * Only considers entries between `startIndex` and `endIndex` (exclusive).
 */
export function findCutPoint(
	entries: SessionEntry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
): CutPointResult {
	const cutPoints = findValidCutPoints(entries, startIndex, endIndex);

	if (cutPoints.length === 0) {
		return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
	}

	// Walk backwards from newest, accumulating estimated message sizes
	let accumulatedTokens = 0;
	let cutIndex = cutPoints[0]; // Default: keep from first message (not header)

	for (let i = endIndex - 1; i >= startIndex; i--) {
		const entry = entries[i];
		if (entry.type !== "message") continue;

		// Estimate this message's size
		const messageTokens = estimateTokens(entry.message);
		accumulatedTokens += messageTokens;

		// Check if we've exceeded the budget
		if (accumulatedTokens >= keepRecentTokens) {
			// Find the closest valid cut point at or after this entry
			for (let c = 0; c < cutPoints.length; c++) {
				if (cutPoints[c] >= i) {
					cutIndex = cutPoints[c];
					break;
				}
			}
			break;
		}
	}

	// Scan backwards from cutIndex to include any non-message entries (bash, settings, etc.)
	while (cutIndex > startIndex) {
		const prevEntry = entries[cutIndex - 1];
		// Stop at session header or compaction boundaries
		if (prevEntry.type === "compaction") {
			break;
		}
		if (prevEntry.type === "message") {
			// Stop if we hit any message
			break;
		}
		// Include this non-message entry (bash, settings change, etc.)
		cutIndex--;
	}

	// Determine if this is a split turn
	const cutEntry = entries[cutIndex];
	const isUserMessage = cutEntry.type === "message" && cutEntry.message.role === "user";
	const turnStartIndex = isUserMessage ? -1 : findTurnStartIndex(entries, cutIndex, startIndex);

	return {
		firstKeptEntryIndex: cutIndex,
		turnStartIndex,
		isSplitTurn: !isUserMessage && turnStartIndex !== -1,
	};
}

// ============================================================================
// Summarization
// ============================================================================

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

/**
 * Update prompt for the replay path. In replay the previous summary is not
 * embedded as a `<previous-summary>` tag in the instruction — it is already in
 * the replayed prefix as the compacted-summary message at the start of the
 * conversation, byte-identical to the last real request.
 */
const UPDATE_SUMMARIZATION_PROMPT_REPLAY = `The conversation starts with a compacted summary of the earlier history. The messages after it are NEW conversation messages to incorporate into that existing summary.

Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

/**
 * Generate or update a conversation summary over the serialization path,
 * returning the provider usage alongside the text.
 * If previousSummary is provided, uses the update prompt to merge.
 */
export async function generateSummaryWithUsage(
	currentMessages: AgentMessage[],
	model: Model<any>,
	reserveTokens: number,
	apiKey: string,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	sessionId?: string,
): Promise<{ text: string; usage: Usage }> {
	const maxTokens = Math.floor(0.8 * reserveTokens);

	// Use update prompt if we have a previous summary, otherwise initial prompt
	let basePrompt = previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT;
	if (customInstructions) {
		basePrompt = `${basePrompt}\n\nAdditional focus: ${customInstructions}`;
	}

	// Serialize conversation to text so model doesn't try to continue it
	// Convert to LLM messages first (handles custom types like bashExecution, custom, etc.)
	const llmMessages = convertToLlm(currentMessages);
	const conversationText = serializeConversation(llmMessages);

	// Build the prompt with conversation wrapped in tags
	let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`;
	if (previousSummary) {
		promptText += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
	}
	promptText += basePrompt;

	const summarizationMessages = [
		{
			role: "user" as const,
			content: [{ type: "text" as const, text: promptText }],
			timestamp: Date.now(),
		},
	];

	const completionOptions = {
		maxTokens,
		signal,
		apiKey,
		...(model.reasoning ? { reasoning: "high" as const } : {}),
		...(sessionId ? { sessionId } : {}),
	};

	const response = await completeSimple(
		model,
		{ systemPrompt: SUMMARIZATION_SYSTEM_PROMPT, messages: summarizationMessages },
		completionOptions,
	);

	if (response.stopReason === "error") {
		throw new Error(`Summarization failed: ${response.errorMessage || "Unknown error"}`);
	}

	const textContent = response.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join("\n");

	return { text: textContent, usage: response.usage };
}

/**
 * Generate a summary of the conversation using the LLM.
 * If previousSummary is provided, uses the update prompt to merge.
 */
export async function generateSummary(
	currentMessages: AgentMessage[],
	model: Model<any>,
	reserveTokens: number,
	apiKey: string,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	sessionId?: string,
): Promise<string> {
	return (
		await generateSummaryWithUsage(
			currentMessages,
			model,
			reserveTokens,
			apiKey,
			signal,
			customInstructions,
			previousSummary,
			sessionId,
		)
	).text;
}

/**
 * Live session state used to build a summary request that replays the exact
 * prefix the server just prefilled on the last real request, so the prefix
 * cache hits. Any mismatch (model switched mid-session, non-deterministic
 * extension transforms) is a cache miss — never a wrong summary.
 */
export interface ReplayContext {
	systemPrompt: string;
	tools: Tool[];
	thinkingLevel: ThinkingLevel;
	contextWindow: number;
	/** Must match the live request path's image filtering (`images.blockImages`)
	 * so the replayed prefix is byte-identical to the last real request. */
	blockImages: boolean;
	/** Extension `context` / `before_provider_request` handlers rewrite the
	 * request, so a replayed prefix would diverge. Skip replay when active. */
	hasTransformingExtensionHandlers: boolean;
}

interface ReplaySummaryResult {
	text: string;
	/** Number of trailing discarded-range entries rolled back into the kept tail. */
	rolledBackCount: number;
	/** Usage from the replayed summary request. */
	usage: Usage;
}

/**
 * Outcome of a replay attempt: either a usable summary or the reason replay
 * could not be used. The reason is recorded on the compaction result so
 * fallbacks are inspectable instead of silent.
 */
type ReplayOutcome = { result: ReplaySummaryResult; reason?: undefined } | { result?: undefined; reason: string };

/**
 * Try to summarize by replaying the live request prefix: the previous
 * compaction-summary message (when one exists — it was messages[0] of the
 * last real request), then the discarded range, then the summarize
 * instruction appended as a clearly labeled final user message. The server
 * prefilled that identical prefix on the last real request, so the prefix
 * cache hits and only the instruction and summary tokens are new.
 *
 * Trailing discarded-range messages roll back until the request fits; the
 * anchor is never rolled back and rolledBackCount indexes the discarded
 * range only, so the caller's kept-tail boundary logic is unaffected.
 */
async function tryReplaySummary(
	discardedMessages: AgentMessage[],
	previousSummaryMessage: AgentMessage | undefined,
	model: Model<any>,
	reserveTokens: number,
	apiKey: string,
	replay: ReplayContext,
	signal?: AbortSignal,
	customInstructions?: string,
	sessionId?: string,
): Promise<ReplayOutcome> {
	if (replay.hasTransformingExtensionHandlers) {
		return { reason: "extension context/before_provider_request handlers active" };
	}
	if (replay.contextWindow <= 0) {
		return { reason: "model context window unknown" };
	}

	const maxTokens = Math.floor(0.8 * reserveTokens);

	// The anchor message carries the previous summary, so the instruction never
	// re-embeds it; prompt selection follows the anchor's presence.
	let basePrompt = previousSummaryMessage ? UPDATE_SUMMARIZATION_PROMPT_REPLAY : SUMMARIZATION_PROMPT;
	if (customInstructions) {
		basePrompt = `${basePrompt}\n\nAdditional focus: ${customInstructions}`;
	}
	const instructionText = `${basePrompt}\n\nDo not continue the task. Do not call any tools. Output only the structured summary.`;

	// Roll trailing discarded-range messages back until the replayed prefix
	// (anchor + range) plus instruction plus summary budget fits the window.
	// Rolled-back messages join the kept tail verbatim (the caller moves
	// firstKeptEntryId), so nothing is lost. The anchor is part of the prefix
	// identity and is never rolled back.
	const instructionTokens = estimateTokens({
		role: "user",
		content: instructionText,
		timestamp: Date.now(),
	} as AgentMessage);
	const prefixMessages = previousSummaryMessage ? [previousSummaryMessage] : [];
	const prefixTokens = prefixMessages.reduce((total, m) => total + estimateTokens(m), 0);
	const replayMessages = discardedMessages.slice();
	let rolledBackCount = 0;
	while (replayMessages.length > 0) {
		const estimated = prefixTokens + replayMessages.reduce((total, m) => total + estimateTokens(m), 0);
		if (estimated + instructionTokens + maxTokens <= replay.contextWindow) break;
		replayMessages.pop();
		rolledBackCount++;
	}
	if (replayMessages.length === 0) {
		return { reason: "replayed prefix does not fit even fully rolled back" };
	}

	let response: AssistantMessage;
	try {
		response = await completeSimple(
			model,
			{
				systemPrompt: replay.systemPrompt,
				messages: [
					...convertToLlmWithBlockImages([...prefixMessages, ...replayMessages], replay.blockImages),
					{
						role: "user" as const,
						content: [{ type: "text" as const, text: instructionText }],
						timestamp: Date.now(),
					},
				],
				tools: replay.tools,
			},
			{
				maxTokens,
				signal,
				apiKey,
				...(replay.thinkingLevel === "off" ? {} : { reasoning: replay.thinkingLevel }),
				...(sessionId ? { sessionId } : {}),
			},
		);
	} catch (error) {
		return { reason: `replay request failed: ${error instanceof Error ? error.message : String(error)}` };
	}

	if (response.stopReason !== "stop") {
		return { reason: `replay response stopped with reason "${response.stopReason}"` };
	}
	if (response.content.some((c) => c.type === "toolCall")) {
		return { reason: "replay response attempted a tool call" };
	}
	const text = response.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join("\n");
	if (!text.trim()) {
		return { reason: "replay response was empty" };
	}

	return { result: { text, rolledBackCount, usage: response.usage } };
}

// ============================================================================
// Compaction Preparation (for extensions)
// ============================================================================

export interface CompactionPreparation {
	/** UUID of first entry to keep */
	firstKeptEntryId: string;
	/** Messages that will be summarized and discarded: the whole live
	 * conversation up to the cut — the previous kept tail (when one exists)
	 * plus everything since. */
	messagesToSummarize: AgentMessage[];
	/** Entry UUIDs parallel to `messagesToSummarize`, so a rolled-back trailing
	 * message can be re-included in the kept tail by moving `firstKeptEntryId`. */
	summarizeEntryIds: string[];
	/** Messages that will be turned into turn prefix summary (if splitting) */
	turnPrefixMessages: AgentMessage[];
	/** Entry UUIDs parallel to `turnPrefixMessages`, so a rolled-back trailing
	 * turn-prefix message can be re-included in the kept tail by moving
	 * `firstKeptEntryId` into the turn prefix. */
	turnPrefixEntryIds: string[];
	/** Whether this is a split turn (cut point in middle of turn) */
	isSplitTurn: boolean;
	tokensBefore: number;
	/** Summary from previous compaction, for iterative update */
	previousSummary?: string;
	/** The previous compaction's summary message, when one exists. It was
	 * messages[0] of the last real request, so the replayed prefix must include
	 * it to stay byte-identical to what the server cached. Built exactly as
	 * buildSessionContext builds it. Never rolled back and never part of the
	 * kept-tail boundary logic. */
	previousSummaryMessage?: AgentMessage;
	/** File operations extracted from messagesToSummarize */
	fileOps: FileOperations;
	/** Compaction settions from settings.jsonl	*/
	settings: CompactionSettings;
}

export function prepareCompaction(
	pathEntries: SessionEntry[],
	settings: CompactionSettings,
): CompactionPreparation | undefined {
	if (pathEntries.length > 0 && pathEntries[pathEntries.length - 1].type === "compaction") {
		return undefined;
	}

	let prevCompactionIndex = -1;
	for (let i = pathEntries.length - 1; i >= 0; i--) {
		if (pathEntries[i].type === "compaction") {
			prevCompactionIndex = i;
			break;
		}
	}
	const boundaryEnd = pathEntries.length;

	// Get previous summary for iterative update. The live conversation starts
	// at the previous compaction's kept boundary: its kept tail is still part
	// of the conversation, so it must be re-summarized here (and replayed for
	// the prefix cache) instead of being silently dropped when this compaction
	// replaces the context. The compaction entry itself contributes the summary
	// message — the replayed prefix's anchor, built exactly as buildSessionContext
	// builds it.
	let previousSummary: string | undefined;
	let previousSummaryMessage: AgentMessage | undefined;
	let contextStartIndex = prevCompactionIndex >= 0 ? prevCompactionIndex + 1 : 0;
	if (prevCompactionIndex >= 0) {
		const prevCompaction = pathEntries[prevCompactionIndex] as CompactionEntry;
		previousSummary = prevCompaction.summary;
		previousSummaryMessage = getMessageFromEntry(prevCompaction);
		const keptStart = pathEntries.findIndex((e) => e.id === prevCompaction.firstKeptEntryId);
		if (keptStart >= 0) {
			contextStartIndex = keptStart;
		}
	}

	// The whole live context: the anchor (when one exists) plus everything from
	// the kept boundary onward, excluding the compaction entry itself.
	const usageMessages: AgentMessage[] = [];
	if (previousSummaryMessage) usageMessages.push(previousSummaryMessage);
	for (let i = contextStartIndex; i < boundaryEnd; i++) {
		if (pathEntries[i].type === "compaction") continue;
		const msg = getMessageFromEntry(pathEntries[i]);
		if (msg) usageMessages.push(msg);
	}
	const tokensBefore = estimateContextTokens(usageMessages).tokens;

	const cutPoint = findCutPoint(pathEntries, contextStartIndex, boundaryEnd, settings.keepRecentTokens);

	// Get UUID of first kept entry
	const firstKeptEntry = pathEntries[cutPoint.firstKeptEntryIndex];
	if (!firstKeptEntry?.id) {
		return undefined; // Session needs migration
	}
	const firstKeptEntryId = firstKeptEntry.id;

	const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;

	// Messages to summarize (will be discarded after summary): the whole live
	// conversation up to the cut — the previous kept tail (when one exists)
	// plus everything since — excluding the compaction entry, whose summary
	// message is the replayed anchor and merges via previousSummary.
	const messagesToSummarize: AgentMessage[] = [];
	const summarizeEntryIds: string[] = [];
	for (let i = contextStartIndex; i < historyEnd; i++) {
		if (pathEntries[i].type === "compaction") continue;
		const msg = getMessageFromEntry(pathEntries[i]);
		if (msg) {
			messagesToSummarize.push(msg);
			summarizeEntryIds.push(pathEntries[i].id);
		}
	}

	// Messages for turn prefix summary (if splitting a turn)
	const turnPrefixMessages: AgentMessage[] = [];
	const turnPrefixEntryIds: string[] = [];
	if (cutPoint.isSplitTurn) {
		for (let i = cutPoint.turnStartIndex; i < cutPoint.firstKeptEntryIndex; i++) {
			// Skip like the range loops above: the compaction entry's summary is
			// the replay anchor; a copy here would duplicate it in the discarded
			// range and diverge the replayed prefix from the live request.
			if (pathEntries[i].type === "compaction") continue;
			const msg = getMessageFromEntry(pathEntries[i]);
			if (msg) {
				turnPrefixMessages.push(msg);
				turnPrefixEntryIds.push(pathEntries[i].id);
			}
		}
	}

	// Extract file operations from messages and previous compaction
	const fileOps = extractFileOperations(messagesToSummarize, pathEntries, prevCompactionIndex);

	// Also extract file ops from turn prefix if splitting
	if (cutPoint.isSplitTurn) {
		for (const msg of turnPrefixMessages) {
			extractFileOpsFromMessage(msg, fileOps);
		}
	}

	return {
		firstKeptEntryId,
		messagesToSummarize,
		summarizeEntryIds,
		turnPrefixMessages,
		turnPrefixEntryIds,
		isSplitTurn: cutPoint.isSplitTurn,
		tokensBefore,
		previousSummary,
		previousSummaryMessage,
		fileOps,
		settings,
	};
}

// ============================================================================
// Main compaction function
// ============================================================================

/**
 * Generate summaries for compaction using prepared data.
 * Returns CompactionResult - SessionManager adds uuid/parentUuid when saving.
 *
 * @param preparation - Pre-calculated preparation from prepareCompaction()
 * @param customInstructions - Optional custom focus for the summary
 */
export async function compact(
	preparation: CompactionPreparation,
	model: Model<any>,
	apiKey: string,
	customInstructions?: string,
	signal?: AbortSignal,
	sessionId?: string,
	replay?: ReplayContext,
): Promise<CompactionResult> {
	const {
		firstKeptEntryId,
		messagesToSummarize,
		summarizeEntryIds,
		turnPrefixMessages,
		turnPrefixEntryIds,
		tokensBefore,
		previousSummary,
		previousSummaryMessage,
		fileOps,
		settings,
	} = preparation;

	// The discarded range is one contiguous run: complete turns plus, for a
	// split turn, the early part of the split turn. Summarize it as a whole;
	// the kept tail follows verbatim either way. Non-split compactions are
	// the same path with an empty turn prefix.
	const discardedMessages = [...messagesToSummarize, ...turnPrefixMessages];
	const discardedEntryIds = [...summarizeEntryIds, ...turnPrefixEntryIds];

	// Replay-based summarization reuses the live request prefix so the server's
	// prefix cache hits. The replayed prefix is the previous compaction-summary
	// message (when one exists — it was messages[0] of the last real request)
	// followed by the discarded range, so it is byte-identical to what the
	// server cached.
	let effectiveFirstKeptEntryId = firstKeptEntryId;
	let summary: string | undefined;
	let summaryUsage: Usage | undefined;
	let summaryPath: "replay" | "serialization" | undefined;
	let fallbackReason: string | undefined;

	if (replay) {
		const outcome = await tryReplaySummary(
			discardedMessages,
			previousSummaryMessage,
			model,
			settings.reserveTokens,
			apiKey,
			replay,
			signal,
			customInstructions,
			sessionId,
		);
		if (outcome.result) {
			// The kept tail must start at the first rolled-back message, at a
			// valid cut point: never at a toolResult, whose tool call would be
			// summarized away and orphan the result. Walk back to the preceding
			// assistant (or other valid) message so the call/result pair is
			// kept verbatim. If the walk runs off the front of the discarded
			// range, discard the replay and fall back to the serialization
			// path with the original firstKeptEntryId. Rollback may move
			// firstKeptEntryId into the turn prefix; rolled-back messages
			// join the kept tail verbatim, so nothing is lost.
			let boundaryValid = true;
			if (outcome.result.rolledBackCount > 0) {
				let keptIndex = discardedMessages.length - outcome.result.rolledBackCount;
				while (keptIndex >= 0 && discardedMessages[keptIndex].role === "toolResult") {
					keptIndex--;
				}
				const keptId = keptIndex >= 0 ? discardedEntryIds[keptIndex] : undefined;
				if (keptId) {
					effectiveFirstKeptEntryId = keptId;
				} else {
					boundaryValid = false;
				}
			}
			if (boundaryValid) {
				summary = outcome.result.text;
				summaryUsage = outcome.result.usage;
				summaryPath = "replay";
			} else {
				fallbackReason = "rollback boundary walked off the front of the discarded range";
			}
		} else {
			fallbackReason = outcome.reason;
		}
	} else {
		fallbackReason = "replay context unavailable";
	}

	if (summary === undefined) {
		// Serialization fallback over the whole discarded range.
		const fallback = await generateSummaryWithUsage(
			discardedMessages,
			model,
			settings.reserveTokens,
			apiKey,
			signal,
			customInstructions,
			previousSummary,
			sessionId,
		);
		summary = fallback.text;
		summaryUsage = fallback.usage;
		summaryPath = "serialization";
	}

	// Compute file lists and append to summary
	const { readFiles, modifiedFiles } = computeFileLists(fileOps);
	summary += formatFileOperations(readFiles, modifiedFiles);

	if (!effectiveFirstKeptEntryId) {
		throw new Error("First kept entry has no UUID - session may need migration");
	}

	return {
		summary,
		firstKeptEntryId: effectiveFirstKeptEntryId,
		tokensBefore,
		usage: summaryUsage,
		summaryPath,
		fallbackReason,
		details: {
			readFiles,
			modifiedFiles,
			summaryUsage,
			summaryPath,
			fallbackReason,
		} as CompactionDetails,
	};
}
