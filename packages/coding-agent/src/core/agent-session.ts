/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { copyFileSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type {
	Agent,
	AgentContext,
	AgentEvent,
	AgentMessage,
	AgentState,
	AgentTool,
	BeforeLlmCallResult,
	ThinkingLevel,
} from "@dreb/agent-core";
import type { AssistantMessage, ImageContent, Message, Model, TextContent, UserMessage } from "@dreb/ai";
import {
	clampThinkingLevel,
	getAvailableThinkingLevels,
	isContextOverflow,
	isOutputLimitExhaustion,
	modelsAreEqual,
	resetApiProviders,
} from "@dreb/ai";
import { getDocsPath, getSubagentSessionsDir } from "../config.js";
import { theme } from "../modes/interactive/theme/theme.js";
import { sleep } from "../utils/sleep.js";
import {
	Automation,
	type AutomationDecision,
	type AutomationDraft,
	type AutomationInputRequest,
	type AutomationRoleOptions,
	type AutomationTurnResult,
	automationDecisionToolNames,
	automationSetupToolNames,
	resolveAutomationModel,
	unattendedUIContext,
} from "./automation.js";
import { guardNudge } from "./automation-prompts.js";
import { type BashResult, executeBash as executeBashCommand, executeBashWithOperations } from "./bash-executor.js";
import {
	type CompactionResult,
	calculateContextTokens,
	collectEntriesForBranchSummary,
	compact,
	estimateContextTokens,
	estimateTokens,
	generateBranchSummary,
	prepareCompaction,
	shouldCompact,
} from "./compaction/index.js";
import { DEFAULT_THINKING_LEVEL } from "./defaults.js";
import type { ResourceDiagnostic } from "./diagnostics.js";
import { DispatchArbiter, type DispatchArbiterDeps } from "./dispatch-arbiter.js";
import { exportSessionToHtml, type ToolHtmlRenderer } from "./export-html/index.js";
import { createToolHtmlRenderer } from "./export-html/tool-renderer.js";
import {
	type ContextUsage,
	type ExtensionCommandContextActions,
	type ExtensionErrorListener,
	ExtensionRunner,
	type ExtensionUIContext,
	type InputSource,
	type LengthRetryEvent,
	type MessageEndEvent,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type SessionBeforeCompactResult,
	type SessionBeforeForkResult,
	type SessionBeforeSwitchResult,
	type SessionBeforeTreeResult,
	type ShutdownHandler,
	type StreamRetryEvent,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolInfo,
	type TreePreparation,
	type TurnEndEvent,
	type TurnStartEvent,
	wrapRegisteredTools,
} from "./extensions/index.js";
import { checkScriptContent, extractScriptPaths, isForbiddenCommand } from "./forbidden-commands.js";
import { type GitRepoState, getGitRepoState, getGitStatusMetadata } from "./git-repo-state.js";
import { findGitRoot } from "./git-root.js";
import {
	deriveK3ContextTierModel,
	isK3256kTier,
	K3_1M_CONTEXT_WINDOW,
	K3_256K_CONTEXT_WINDOW,
	K3_UPGRADE_CUTOFF_TOKENS,
	shouldUpgradeK3Tier,
} from "./k3-context-tier.js";
import { log } from "./logger.js";
import type { BashExecutionMessage, CustomMessage } from "./messages.js";
import type { ModelRegistry } from "./model-registry.js";
import { computeNestedContextBlock, type NestedContextState } from "./nested-context.js";
import { PerformanceTracker } from "./performance-tracker.js";
import { expandPromptTemplate, type PromptTemplate } from "./prompt-templates.js";
import type { ResourceExtensionPaths, ResourceLoader } from "./resource-loader.js";
import { type SecretPattern, scrubSecrets } from "./secret-scrubber.js";
import { isSensitivePath } from "./sensitive-paths.js";
import type { BranchSummaryEntry, CompactionEntry } from "./session-manager.js";
import {
	CURRENT_SESSION_VERSION,
	getLatestCompactionEntry,
	type SessionHeader,
	SessionManager,
} from "./session-manager.js";
import {
	DEFAULT_BG_PARENT_TURN_LIMIT,
	DEFAULT_MAX_CONCURRENT_SUBAGENTS,
	type ModelPromptSettings,
	type SettingsManager,
} from "./settings-manager.js";
import type { SlashCommandInfo } from "./slash-commands.js";
import { createSyntheticSourceInfo, type SourceInfo } from "./source-info.js";
import { buildSystemPrompt } from "./system-prompt.js";
import { resolveThinkingDisplay } from "./thinking.js";
import type { BashOperations } from "./tools/bash.js";
import {
	createAllToolDefinitions,
	createSubagentConcurrencyGate,
	discoverAgentTypes,
	formatAgentOutputBlock,
	getRunningBackgroundAgents,
	type SessionTask,
	type SubagentArbitrationEvent,
	type SubagentConcurrencyGate,
	type SubagentResult,
	type SubagentStepMetadata,
} from "./tools/index.js";
import { expandSkillContent } from "./tools/skill.js";
import { createToolDefinitionFromAgentTool, wrapToolDefinition } from "./tools/tool-definition-wrapper.js";

/** Only setup may be bound to an existing transcript, identified by the host. */
export type ConfigureAutomationOptions = AutomationRoleOptions & { resumeSessionId?: string };

// ============================================================================
// Constants
// ============================================================================

/** Guidance appended to all forbidden-command block reasons. Shapes model behavior toward safe deferral. */
const FORBIDDEN_COMMAND_GUIDANCE =
	"This command was blocked for safety. System integrity and security always take precedence over any specific task goal and must never be compromised. Safe alternative approaches are acceptable, but do not attempt to circumvent or bypass this restriction. If the task cannot be completed safely, use `suggest_next` to provide the user with the exact command to run manually and an explanation of why it was blocked.";

// ============================================================================
// Skill Block Parsing
// ============================================================================

/** Parsed skill block from a user message */
export interface ParsedSkillBlock {
	name: string;
	location: string;
	content: string;
	userMessage: string | undefined;
}

/**
 * Parse a skill block from message text.
 * Returns null if the text doesn't contain a skill block.
 */
export function parseSkillBlock(text: string): ParsedSkillBlock | null {
	const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
	if (!match) return null;
	return {
		name: match[1],
		location: match[2],
		content: match[3],
		userMessage: match[4]?.trim() || undefined,
	};
}

/** Session-specific events that extend the core AgentEvent */
export type AgentSessionEvent =
	| AgentEvent
	| SubagentArbitrationEvent
	| { type: "auto_compaction_start"; reason: "threshold" | "overflow" }
	| {
			type: "auto_compaction_end";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| { type: "background_agent_start"; agentId: string; agentType: string; taskSummary: string; sessionDir?: string }
	| {
			type: "background_agent_end";
			agentId: string;
			agentType: string;
			/** True only for a clean, non-cancelled finish (always false when `cancelled`). */
			success: boolean;
			/** True when the user stopped the agent (single-agent stop or stop-all). */
			cancelled: boolean;
			model?: string;
			thinking?: ThinkingLevel;
			steps?: SubagentStepMetadata[];
			sessionFile?: string;
	  }
	| {
			type: "background_agent_event";
			agentId: string;
			/** A single AgentSessionEvent (or session header) emitted by the background child process, relayed verbatim. */
			event: Record<string, unknown>;
	  }
	| { type: "parent_paused_for_background_agents"; runningAgentCount: number; turnsUsed: number; turnLimit: number }
	| { type: "session_name_changed"; name: string }
	| { type: "tasks_update"; tasks: readonly SessionTask[] }
	| { type: "suggest_next"; command: string }
	| {
			/** The wire model tier auto-upgraded because the session context outgrew the smaller tier (e.g. Kimi K3 256k → 1M). */
			type: "context_window_upgrade";
			provider: string;
			modelId: string;
			fromContextWindow: number;
			toContextWindow: number;
	  };

/** Listener function for agent session events */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

// ============================================================================
// Types
// ============================================================================

export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for skills, prompts, themes, context files, system prompt */
	resourceLoader: ResourceLoader;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Model registry for API key resolution and model discovery */
	modelRegistry: ModelRegistry;
	/** Initial active built-in tool names. Default: [read, bash, edit, write] */
	initialActiveToolNames?: string[];
	/** Parent-session concurrency setting captured at startup. Zero disables the subagent tool. */
	maxConcurrentSubagents?: number;
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
	/** Mutable ref used by Agent to access the current ExtensionRunner */
	extensionRunnerRef?: { current?: ExtensionRunner };
	/** UI type for system prompt context (e.g. "tui", "telegram", "rpc") */
	uiType?: string;
	/** Optional performance tracker override, primarily for isolated tests. */
	performanceTracker?: PerformanceTracker;
	/** Inject the headless arbiter completion seam for deterministic, offline integration tests. */
	dispatchArbiterComplete?: DispatchArbiterDeps["complete"];
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	commandContextActions?: ExtensionCommandContextActions;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
}

/** @internal Identifies the exact prompt handoff for interactive callers. Symbol keys are not RPC-serialized. */
export const promptDispatchCallback = Symbol("dreb.promptDispatchCallback");

/** Options for AgentSession.prompt() */
export interface PromptOptions {
	/** Whether to expand file-based prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/** Source of input for extension input event handlers. Defaults to "interactive". */
	source?: InputSource;
	/** @internal Called immediately before this exact prompt is handed to the agent. */
	[promptDispatchCallback]?: (messages: AgentMessage[]) => void;
}

type BeforeAgentStartResult = Awaited<ReturnType<ExtensionRunner["emitBeforeAgentStart"]>>;

interface HeldCompactionInput {
	id: number;
	compactionGeneration: number;
	text: string;
	images?: ImageContent[];
	options?: PromptOptions;
	done: Promise<void>;
	resolveDone: () => void;
	rejectDone: (reason?: unknown) => void;
	dispatch: Promise<void>;
	resolveDispatch: () => void;
	rejectDispatch: (reason?: unknown) => void;
	dispatched: boolean;
	/** True once agent.prompt() or a queue operation has been handed off. */
	dispatchStarted: boolean;
	startedRun: boolean;
	/** False for raw prompts that still need extension/input/template processing. */
	prepared: boolean;
	/** Cached before_agent_start result so a held retry does not repeat extension side effects. */
	beforeAgentStartPrepared: boolean;
	beforeAgentStartResult?: BeforeAgentStartResult;
	/** Final dispatch data cached before a hold checkpoint, so retries cannot lose context. */
	preparedDispatchMessages?: AgentMessage[];
	preparedDispatchSystemPrompt?: string;
	/** Steer/follow-up entries remain queue-only even when the agent is idle. */
	queueOnly: boolean;
	/** Failed compaction end listeners may deliver input without re-holding it. */
	allowFailedCompactionEnd: boolean;
	state: "preparing" | "held" | "dispatched" | "settled" | "cancelled";
	/** Invalidates an older asynchronous preparation when input is held or cancelled. */
	operation: number;
	superseded: boolean;
	/** Resolves when the previous preparation attempt has stopped using this entry. */
	preparationDone: Promise<void>;
	resolvePreparation: () => void;
}

interface CompactionInputOperation {
	entry: HeldCompactionInput;
	id: number;
	resolvePreparation: () => void;
	/** Identifies the drain that owns this operation, if any. */
	drainGeneration?: number;
}

interface AutomaticContinuationHandoff {
	started: boolean;
	cancelled: boolean;
	compaction: boolean;
	timer?: ReturnType<typeof setTimeout>;
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	subagentCost?: number;
	contextUsage?: ContextUsage;
}

interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

// ============================================================================
// Constants
// ============================================================================

const MIN_PERFORMANCE_DURATION_MS = 10;

// ============================================================================
// AgentSession Class
// ============================================================================

export class AgentSession {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;
	/** Root used for all new subagent child-session writes in this session. */
	readonly subagentSessionsDir: string;
	/** Ordered restart-discovery roots: configured write root first, then legacy when different. */
	readonly subagentSessionDiscoveryRoots: readonly string[];

	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	// Event subscription state
	private _unsubscribeAgent?: () => void;
	private _eventListeners: AgentSessionEventListener[] = [];
	private _agentEventQueue: Promise<void> = Promise.resolve();
	/**
	 * Agent events queued on `_agentEventQueue` that haven't finished processing yet.
	 * Persistence happens there, so the session log lags agent state until this is 0.
	 */
	private _agentEventsInFlight = 0;

	/** Tracks pending steering messages for UI display. Removed when delivered. */
	private _steeringMessages: Array<{ text: string; images?: ImageContent[] }> = [];
	/** Tracks pending follow-up messages for UI display. Removed when delivered. */
	private _followUpMessages: Array<{ text: string; images?: ImageContent[] }> = [];
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: CustomMessage[] = [];

	// Compaction state
	private _compactionAbortController: AbortController | undefined = undefined;
	private _autoCompactionAbortController: AbortController | undefined = undefined;
	/** The in-flight auto-compaction run (any start path), if any. */
	private _autoCompactionInFlight: Promise<void> | undefined = undefined;
	private _autoCompactionGeneration = 0;
	private _autoCompactionEndGeneration = 0;
	private _autoCompactionEndAllowInput = false;
	private _compactionLifecycleCancellationInProgress = false;
	private _automaticContinuationTimers = new Set<ReturnType<typeof setTimeout>>();
	/** Scheduled or active automatic continuations, including fired handoffs still awaiting input. */
	private _automaticContinuationHandoffs = new Set<AutomaticContinuationHandoff>();
	/** Serializes auto-compaction checks so two never run concurrently. */
	private _autoCompactionChain: Promise<void> = Promise.resolve();
	/** Holds new input until the active auto-compaction has replaced the context. */
	private _compactionInputHoldActive = false;
	/** True while held input is being dispatched in arrival order. */
	private _compactionInputDraining = false;
	private _compactionInputQueue: HeldCompactionInput[] = [];
	/** Current drain, shared with the continuation timer so it can wait for dispatch. */
	private _compactionInputDrainPromise: Promise<boolean> | undefined;
	/** Idle-origin inputs reserve their arrival position before any asynchronous work. */
	private _compactionInputEntries = new Map<number, HeldCompactionInput>();
	private _nextCompactionInputId = 0;
	private _compactionInputDrainGeneration = 0;
	/** Incremented when a non-empty clear supersedes compaction input or continuation work. */
	private _compactionInputClearGeneration = 0;
	private _compactionInputHandoffStartedRun = false;
	private _overflowRecoveryAttempted = false;

	// Branch summarization state
	private _branchSummaryAbortController: AbortController | undefined = undefined;

	// Retry state
	private _retryAbortController: AbortController | undefined = undefined;
	private _retryAttempt = 0;
	private _retryPromise: Promise<void> | undefined = undefined;
	private _retryResolve: (() => void) | undefined = undefined;

	// Context recovery state. A run that ends in an error can be followed by an automatic
	// continuation: compact-and-retry after an overflow, a K3 context-tier upgrade, or a compaction
	// that removed the trailing error. prompt() waits for it, as it does for an auto-retry.
	private _recoveryPromise: Promise<void> | undefined = undefined;
	private _recoveryResolve: (() => void) | undefined = undefined;
	/** Count of scheduled automatic continuations, so agent_end processing can tell whether it scheduled one. */
	private _automaticContinuations = 0;

	// Bash execution state
	private _bashAbortController: AbortController | undefined = undefined;
	private _pendingBashMessages: BashExecutionMessage[] = [];

	/**
	 * Background-agent cancellation notices that arrived while the parent was busy (see
	 * `_canDeliverCancellationNotices`). Appending them then could land a user message
	 * between an assistant tool call and its result, or ahead of messages not yet persisted.
	 * They are held until the parent is idle again, or are persisted to their session before
	 * it is replaced.
	 */
	private _pendingCancellationNotices: Message[] = [];

	// Extension system
	private _extensionRunner: ExtensionRunner | undefined = undefined;
	private _turnIndex = 0;

	private _resourceLoader: ResourceLoader;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	private _cwd: string;
	/**
	 * Per-session realpaths of context files already loaded (seeded lazily from the
	 * session-start context set). Ensures each nested AGENTS.md/CLAUDE.md is injected
	 * at most once. `undefined` until first use.
	 */
	private _nestedContextLoaded: Set<string> | undefined;
	/** Negative cache of target directories already scanned for nested context. */
	private _nestedContextScannedDirs: Set<string> = new Set();
	private _extensionRunnerRef?: { current?: ExtensionRunner };
	private _initialActiveToolNames?: string[];
	private _baseToolsOverride?: Record<string, AgentTool>;
	private _extensionUIContext?: ExtensionUIContext;
	private _extensionCommandContextActions?: ExtensionCommandContextActions;
	private _extensionShutdownHandler?: ShutdownHandler;
	private _extensionErrorListener?: ExtensionErrorListener;
	private _extensionErrorUnsubscriber?: () => void;

	// Model registry for API key resolution
	private _modelRegistry: ModelRegistry;

	// Session tasks (in-memory, lost on session end)
	private _tasks: SessionTask[] = [];

	// Background agent turn limiter (Layer D): counts LLM turns that started while bg agents were running.
	// Reset when a bg agent delivers results. No limit when no bg agents are active.
	// BG_TURN_LIMIT is the default cap; users can retune or disable it via
	// settings (backgroundAgents.parentTurnLimit / parentTurnGuardrail).
	private _bgTurnCounter = 0;
	private _bgRunningAtTurnStart = false;
	private _bgPauseNotified = false;
	private static readonly BG_TURN_LIMIT = DEFAULT_BG_PARENT_TURN_LIMIT;

	// Sentinel monitor state (Layer B): tracks whether we've already steered for this streaming response
	private _sentinelSteered = false;

	// Guardrail unsubscribe functions (must be cleaned up on dispose)
	private _unsubscribeGuardrailSentinel?: () => void;
	private _unsubscribeGuardrailCounter?: () => void;

	// Tool registry for extension getTools/setTools
	private _toolRegistry: Map<string, AgentTool> = new Map();
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();

	// Base system prompt (without extension appends) - used to apply fresh appends each turn
	private _baseSystemPrompt = "";
	private _uiType?: string;
	private readonly _maxConcurrentSubagents: number;
	private readonly _subagentsDisabledBySetting: boolean;
	/**
	 * Session-owned concurrency gate. Created once and reused across `_buildRuntime` rebuilds so
	 * the running-child count stays accurate through `/reload` while children launched before the
	 * reload are still in flight.
	 */
	private readonly _subagentConcurrencyGate: SubagentConcurrencyGate;

	private performanceTracker: PerformanceTracker;
	private _ownsPerformanceTracker: boolean;

	// Git repo state captured once at session start
	private _gitRepoState: GitRepoState | undefined;

	// Fully headless pre-spawn router. It owns only bounded parent activity context.
	private _dispatchArbiter: DispatchArbiter;

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		this.sessionManager = config.sessionManager;
		this.settingsManager = config.settingsManager;
		if (config.performanceTracker !== undefined) {
			this.performanceTracker = config.performanceTracker;
			this._ownsPerformanceTracker = false;
		} else if (process.env.VITEST) {
			// In tests, use an isolated temp log to avoid polluting the real performance log
			this.performanceTracker = new PerformanceTracker(
				join(tmpdir(), `dreb-perf-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`),
			);
			this._ownsPerformanceTracker = true;
		} else {
			this.performanceTracker = new PerformanceTracker();
			this._ownsPerformanceTracker = true;
		}
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		const legacySubagentSessionsDir = getSubagentSessionsDir();
		this.subagentSessionsDir = getSubagentSessionsDir(this.settingsManager.getGlobalSubagentSessionDir(), this._cwd);
		const comparableSubagentRoot = (path: string) => {
			const resolved = resolve(path);
			return process.platform === "win32" ? resolved.toLowerCase() : resolved;
		};
		this.subagentSessionDiscoveryRoots =
			comparableSubagentRoot(this.subagentSessionsDir) === comparableSubagentRoot(legacySubagentSessionsDir)
				? [this.subagentSessionsDir]
				: [this.subagentSessionsDir, legacySubagentSessionsDir];
		this._modelRegistry = config.modelRegistry;
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._baseToolsOverride = config.baseToolsOverride;
		this._uiType = config.uiType;
		const configuredMaxConcurrentSubagents =
			config.maxConcurrentSubagents ?? this.settingsManager.getMaxConcurrentSubagents();
		if (!Number.isSafeInteger(configuredMaxConcurrentSubagents) || configuredMaxConcurrentSubagents < 0) {
			throw new Error("maxConcurrentSubagents must be a non-negative whole number");
		}
		const isChildAgentSession = this.sessionManager.getHeader()?.agentType !== undefined;
		this._subagentsDisabledBySetting = !isChildAgentSession && configuredMaxConcurrentSubagents === 0;
		this._maxConcurrentSubagents =
			configuredMaxConcurrentSubagents > 0 ? configuredMaxConcurrentSubagents : DEFAULT_MAX_CONCURRENT_SUBAGENTS;
		this._subagentConcurrencyGate = createSubagentConcurrencyGate(this._maxConcurrentSubagents);

		// Capture git repo state once at session start (before building runtime/system prompt)
		this._gitRepoState = getGitRepoState(this._cwd) ?? undefined;

		this._dispatchArbiter = new DispatchArbiter({
			getSettings: () => this.settingsManager.getGlobalSubagentArbiterSettings(),
			getCandidateModels: () => this._scopedModels,
			getModelRegistry: () => this._modelRegistry,
			getMessages: () => this.agent.state.messages,
			getParentModel: () => this.model,
			getSessionTitle: () => this.sessionName,
			getSessionId: () => this.sessionId,
			getRepoMetadata: (cwd) => {
				const gitRoot = findGitRoot(cwd);
				const isSessionCwd = resolve(cwd) === resolve(this._cwd);
				const currentStatus = gitRoot
					? (getGitStatusMetadata(cwd) ?? (isSessionCwd ? this._gitRepoState : undefined))
					: undefined;
				return {
					repo: gitRoot ? basename(gitRoot) : undefined,
					cwd,
					branch: currentStatus?.branch,
					dirtyCount: currentStatus?.dirtyCount,
				};
			},
			getExtraSecretPatterns: () => this._compileExtraSecretPatterns(),
			complete: config.dispatchArbiterComplete,
		});

		// Always subscribe to agent events for internal handling
		// (session persistence, extensions, auto-compaction, retry logic)
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
		this._installAgentToolHooks();
		this._installBackgroundAgentGuardrails();
		this._installMidTurnCompactionHook();

		this._buildRuntime({
			activeToolNames: this._initialActiveToolNames,
			includeAllExtensionTools: true,
		});
	}

	/** Model registry for API key resolution and model discovery */
	get modelRegistry(): ModelRegistry {
		return this._modelRegistry;
	}

	/** Performance tracker for recording and querying model throughput */
	getPerformanceTracker(): PerformanceTracker {
		return this.performanceTracker;
	}

	private _compileExtraSecretPatterns(): SecretPattern[] | undefined {
		return this.settingsManager.getSecretOutputPatterns()?.flatMap((pattern) => {
			if (!pattern.pattern || typeof pattern.pattern !== "string" || pattern.pattern.trim() === "") {
				console.warn(
					`[secret-scrubber] Skipping empty or invalid pattern in secretOutputPatterns: "${pattern.name}"`,
				);
				return [];
			}
			try {
				return [{ name: pattern.name, pattern: new RegExp(pattern.pattern, "g") }];
			} catch (error) {
				console.warn(
					`[secret-scrubber] Skipping invalid regex in secretOutputPatterns "${pattern.name}": ${pattern.pattern} — ${error instanceof Error ? error.message : String(error)}`,
				);
				return [];
			}
		});
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	private _installAgentToolHooks(): void {
		this.agent.setBeforeToolCall(async ({ toolCall, args }) => {
			// Check forbidden commands — this guard cannot be bypassed by extensions or skills
			if (toolCall.name === "bash") {
				const command = (args as Record<string, unknown>)?.command;
				if (typeof command === "string") {
					const customPatterns = this.settingsManager?.getForbiddenCommands();
					const pattern = isForbiddenCommand(command, customPatterns);
					if (pattern) {
						return {
							block: true as const,
							reason: `Command blocked by forbidden-commands guard: "${pattern}" matched "${command}".\n\n${FORBIDDEN_COMMAND_GUIDANCE}`,
						};
					}

					// Check script files referenced by the command (e.g., bash script.sh)
					const scriptPaths = extractScriptPaths(command);
					if (scriptPaths.length > 0) {
						const { readFileSync, existsSync } = await import("node:fs");
						const { resolve } = await import("node:path");
						const cwd = this._cwd;

						for (const scriptPath of scriptPaths) {
							const resolved = resolve(cwd, scriptPath);
							if (existsSync(resolved)) {
								try {
									const content = readFileSync(resolved, "utf-8");
									const match = checkScriptContent(content, customPatterns);
									if (match) {
										return {
											block: true as const,
											reason: `Command blocked by forbidden-commands guard: script "${scriptPath}" contains forbidden command at line ${match.line}: "${match.text}" (matched pattern "${match.pattern}").\n\n${FORBIDDEN_COMMAND_GUIDANCE}`,
										};
									}
								} catch {
									// File not readable — skip (could be binary, permission denied, etc.)
								}
							}
						}
					}
				}
			}

			// Check sensitive file paths — blocks read tool access to credential files
			if (toolCall.name === "read") {
				const filePath = (args as Record<string, unknown>)?.path;
				if (typeof filePath === "string") {
					const extraSensitivePaths = this.settingsManager?.getSensitiveFilePaths();
					const sensitiveResult = isSensitivePath(filePath, extraSensitivePaths);
					if (sensitiveResult.blocked) {
						return {
							block: true as const,
							reason: `File blocked by sensitive-path guard: "${sensitiveResult.pattern}". This file contains credentials that should not be sent to the model.`,
						};
					}
				}
			}

			const runner = this._extensionRunner;
			if (!runner?.hasHandlers("tool_call")) {
				return undefined;
			}

			await this._agentEventQueue;

			try {
				return await runner.emitToolCall({
					type: "tool_call",
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					input: args as Record<string, unknown>,
				});
			} catch (err) {
				if (err instanceof Error) {
					throw err;
				}
				throw new Error(`Extension failed, blocking execution: ${String(err)}`);
			}
		});

		this.agent.setAfterToolCall(async ({ toolCall, args, result, isError }) => {
			// Scrub secrets from tool output — runs before extensions, cannot be bypassed
			let scrubbedContent = result.content;
			const compiledExtras = this._compileExtraSecretPatterns();
			let totalRedactions = 0;
			scrubbedContent = scrubbedContent.map((item) => {
				if (item.type === "text" && item.text) {
					const { scrubbed, redactionCount } = scrubSecrets(item.text, compiledExtras);
					totalRedactions += redactionCount;
					if (redactionCount > 0) {
						return { ...item, text: scrubbed };
					}
				}
				return item;
			});

			// Build override result if secrets were scrubbed
			let scrubOverride: { content?: typeof scrubbedContent; details?: unknown } | undefined;
			if (totalRedactions > 0) {
				scrubOverride = { content: scrubbedContent };
			}

			// Nested-context auto-load: cache-safe injection that rides on the tool result
			// (does not rebuild the system prompt). Computed once per tool call.
			const nestedBlock = this._computeNestedContextBlock(toolCall.name, args as Record<string, unknown>);
			const scrubbedNestedBlock = nestedBlock ? scrubSecrets(nestedBlock, compiledExtras).scrubbed : null;
			const withNested = (base: typeof scrubbedContent): typeof scrubbedContent =>
				scrubbedNestedBlock ? [...base, { type: "text" as const, text: scrubbedNestedBlock }] : base;

			const runner = this._extensionRunner;
			if (!runner?.hasHandlers("tool_result")) {
				if (nestedBlock) {
					return { content: withNested(scrubbedContent), details: scrubOverride?.details };
				}
				return scrubOverride;
			}

			const hookResult = await runner.emitToolResult({
				type: "tool_result",
				toolName: toolCall.name,
				toolCallId: toolCall.id,
				input: args as Record<string, unknown>,
				content: scrubbedContent,
				details: isError ? undefined : result.details,
				isError,
			});

			if (!hookResult || isError) {
				if (nestedBlock) {
					return { content: withNested(scrubbedContent), details: scrubOverride?.details };
				}
				return scrubOverride;
			}

			const finalContent = hookResult.content ?? scrubOverride?.content;
			if (nestedBlock) {
				return { content: withNested(finalContent ?? scrubbedContent), details: hookResult.details };
			}
			return {
				content: finalContent,
				details: hookResult.details,
			};
		});
	}

	/**
	 * Compute a nested-context injection block for a tool call, or `null` when nothing
	 * should be injected. Resolves the directory the tool operates in, walks up to a
	 * sensible ceiling collecting not-yet-loaded AGENTS.md/CLAUDE.md files, and formats
	 * them. Each directory is scanned at most once (negative cache) and each file is
	 * injected at most once per session (realpath dedup). Every decision consumes the
	 * refreshed global-only trust policy; absent settings managers fail closed.
	 */
	private _computeNestedContextBlock(toolName: string, args: Record<string, unknown>): string | null {
		const policy = this.settingsManager?.getGlobalContextTrustPolicy() ?? {
			unrestricted: false,
			trustedFolders: [],
		};
		if (!policy.unrestricted && policy.trustedFolders.length === 0) return null;

		// Seed the per-session loaded set from the context files loaded at session start so
		// ancestor files are never re-injected.
		if (!this._nestedContextLoaded) {
			this._nestedContextLoaded = new Set<string>();
			for (const file of this._resourceLoader.getAgentsFiles().agentsFiles) {
				try {
					this._nestedContextLoaded.add(realpathSync(file.path));
				} catch {
					this._nestedContextLoaded.add(file.path);
				}
			}
		}

		const state: NestedContextState = {
			policy,
			cwd: this._cwd,
			loaded: this._nestedContextLoaded,
			scannedDirs: this._nestedContextScannedDirs,
		};
		return computeNestedContextBlock(toolName, args, state);
	}

	/**
	 * Install guardrails for background agent interactions:
	 * - Layer B: Sentinel monitor — steer if the parent model generates suspicious tokens
	 * - Layer D: Turn limiter — restrict parent to N turns while bg agents are running
	 */
	private _installBackgroundAgentGuardrails(): void {
		// Layer B: Sentinel monitor — detect hallucinated bg agent responses in streaming output.
		// Resets per assistant message; fires at most once per streaming response.
		this._unsubscribeGuardrailSentinel = this.agent.subscribe((event) => {
			// Reset sentinel flag at the start of each new assistant message
			if (event.type === "message_start" && event.message.role === "assistant") {
				this._sentinelSteered = false;
				return;
			}

			if (event.type !== "message_update") return;
			const ame = event.assistantMessageEvent;
			if (ame.type !== "text_delta") return;

			// Only activate when background agents are running
			const bgRunning = getRunningBackgroundAgents();
			if (bgRunning.length === 0) return;

			// Don't steer twice for the same streaming response
			if (this._sentinelSteered) return;

			// Check the partial text accumulated so far for the sentinel pattern.
			// <background-agent-complete> is a synthetic tag only produced by the system —
			// the model should never generate it.
			const partial = event.message as AssistantMessage;
			const textBlock = partial.content?.find((c): c is TextContent => c.type === "text");
			const text = textBlock?.text ?? "";
			if (text.includes("<background-agent-complete>")) {
				this._sentinelSteered = true;
				this.agent.steer({
					role: "user",
					content: [
						{
							type: "text",
							text: "You appear to be fabricating a background agent response. Background agents have not completed yet — their results arrive as system messages. Stop generating and wait for real results. If you are intentionally writing content containing this tag (e.g. in a code block), acknowledge this and continue.",
						},
					],
					timestamp: Date.now(),
				});
			}
		});

		// Layer D: Turn limiter — cap parent turns while bg agents are running.
		// Count only turns that started with bg agents already running; the launch turn itself is excluded.
		this._unsubscribeGuardrailCounter = this.agent.subscribe((event) => {
			if (event.type === "turn_start") {
				this._bgRunningAtTurnStart = getRunningBackgroundAgents().length > 0;
				// Re-arm the pause notification for each new run. Within a single paused
				// episode the loop breaks (shouldContinue → false) before turn_start fires,
				// so re-entrant shouldContinue polls stay deduped; a genuinely new run
				// (e.g. the user sends a message to continue) re-arms and re-notifies if it
				// re-pauses, instead of breaking silently.
				this._bgPauseNotified = false;
				return;
			}
			if (event.type !== "turn_end") return;
			const bgRunning = getRunningBackgroundAgents();
			if (bgRunning.length === 0) {
				this._resetBgGuardrailState();
				return;
			}
			if (this._bgRunningAtTurnStart) {
				this._bgTurnCounter++;
			}
		});

		// shouldContinue callback — checked before each subsequent LLM call.
		// Does NOT inject a steer warning — the loop is already stopping, and any
		// queued warning would go stale (consumed in the next run after bg agents
		// have already delivered results, making the warning factually wrong).
		//
		// Instead, when the guardrail halts the parent, we emit a frontend/session
		// event (`parent_paused_for_background_agents`) so the TUI and Telegram can surface a
		// friendly, non-error notification. The guardrail can be disabled or its
		// turn limit retuned via settings (backgroundAgents.parentTurnGuardrail /
		// parentTurnLimit).
		this.agent.setShouldContinue(() => {
			// A dialog in an unattended role ends the turn: nobody answers it, the Guard reviews it.
			if (this._automationTurn?.inputRequested) return false;
			const bgRunning = getRunningBackgroundAgents();
			if (bgRunning.length === 0) {
				this._resetBgGuardrailState();
				return true;
			}
			const { enabled, turnLimit } = this.settingsManager?.getBackgroundAgentGuardrailSettings() ?? {
				enabled: true,
				turnLimit: AgentSession.BG_TURN_LIMIT,
			};
			// Guardrail disabled — advanced opt-out: parent keeps running while bg agents work.
			if (!enabled) return true;
			if (this._bgTurnCounter >= turnLimit) {
				if (!this._bgPauseNotified) {
					this._emit({
						type: "parent_paused_for_background_agents",
						runningAgentCount: bgRunning.length,
						turnsUsed: this._bgTurnCounter,
						turnLimit,
					});
					this._bgPauseNotified = true;
				}
				return false;
			}
			return true;
		});
	}

	/** Install the settled pre-request hook used for mid-turn compaction. */
	private _installMidTurnCompactionHook(): void {
		this.agent.setBeforeLlmCall((context, signal) => this._prepareForLlmCall(context, signal));
	}

	/**
	 * Compact between tool-loop requests without starting a second Agent loop.
	 * Session persistence is asynchronous, so wait for prior message events before
	 * preparing a summary from the current branch.
	 */
	private async _prepareForLlmCall(
		context: AgentContext,
		signal?: AbortSignal,
	): Promise<BeforeLlmCallResult | undefined> {
		await this._agentEventQueue.catch(() => undefined);
		if (signal?.aborted) return undefined;

		const loopTail = context.messages[context.messages.length - 1];
		if (loopTail?.role !== "user" && loopTail?.role !== "toolResult") {
			return undefined;
		}

		const messages = this.agent.state.messages;
		const lastMessage = messages[messages.length - 1];
		if (lastMessage?.role !== "user" && lastMessage?.role !== "toolResult") {
			return undefined;
		}

		const settings = { ...this.settingsManager.getCompactionSettings(), enabled: this.autoCompactionEnabled };
		let contextWindow = this.model?.contextWindow ?? 0;
		const estimate = estimateContextTokens(messages);
		let contextTokens = estimate.tokens;

		// A retained assistant message can still carry pre-compaction usage. For the
		// first request after compaction, estimate the rebuilt context from message
		// content instead of reusing that stale high-water mark.
		const compactionEntry = getLatestCompactionEntry(this.sessionManager.getBranch());
		if (compactionEntry && estimate.lastUsageIndex !== null) {
			const usageMessage = messages[estimate.lastUsageIndex];
			if (
				usageMessage.role === "assistant" &&
				usageMessage.timestamp <= new Date(compactionEntry.timestamp).getTime()
			) {
				contextTokens = messages.reduce((total, message) => total + estimateTokens(message), 0);
			}
		}

		// Preserve K3's tier behavior at the new mid-turn check. If the tier changes,
		// the hook result refreshes the active loop model before its next request.
		if (shouldUpgradeK3Tier(this.model, contextTokens)) {
			const userCompactPoint = K3_256K_CONTEXT_WINDOW - settings.reserveTokens;
			const userThresholdPreempts =
				settings.enabled && userCompactPoint < K3_UPGRADE_CUTOFF_TOKENS && contextTokens > userCompactPoint;
			if (!userThresholdPreempts) {
				this._tryUpgradeK3ContextTier();
				contextWindow = this.model?.contextWindow ?? contextWindow;
			}
		}

		if (!shouldCompact(contextTokens, contextWindow, settings)) {
			return this.model ? { model: this.model } : undefined;
		}

		// `willRetry: true` tells event consumers that another request is imminent;
		// `requestWillFollow` prevents a re-entrant agent.continue() call.
		await this._trackAutoCompaction("threshold", true, true);
		return {
			messages: this.agent.state.messages,
			...(this.model ? { model: this.model } : {}),
		};
	}

	/**
	 * Reset the background-agent guardrail counter and the pause-notified flag together.
	 * These two fields are one logical unit — they must always reset in lockstep so a new
	 * pause episode both restarts the turn budget and re-arms the pause notification.
	 */
	private _resetBgGuardrailState(): void {
		this._bgTurnCounter = 0;
		this._bgPauseNotified = false;
	}

	/**
	 * Handle background agent completion — builds the delivery message and routes
	 * it to the parent agent via the appropriate channel (steer, prompt, or appendMessage).
	 *
	 * Extracted from `_buildRuntime` for testability.
	 */
	_handleBackgroundComplete(agentId: string, result: SubagentResult, cancelled: boolean): void {
		const automationTurn = this._automationTurn;
		const parts: string[] = [];
		if (result.model || result.thinking) {
			const metadata = [
				result.model ? `model: ${result.model}` : undefined,
				result.thinking ? `thinking: ${result.thinking}` : undefined,
			]
				.filter((value): value is string => value !== undefined)
				.join(", ");
			parts.push(`Execution metadata: ${metadata}`);
		}
		if (cancelled) {
			parts.push("This agent was cancelled by the user.");
		}
		const failed = !cancelled && (result.exitCode !== 0 || !!result.errorMessage);
		if (failed) {
			parts.push(`Error: ${result.errorMessage || "unknown"}`);
		}
		if (result.notes && result.notes.length > 0) {
			parts.push(...result.notes);
		}
		if (result.output) {
			// The agent's own words are delimited from the system lines around them. A chain's
			// output is already a per-step report with each step's output delimited
			// (formatSingleResult), so it is not wrapped again.
			const isChain = result.steps !== undefined;
			parts.push(isChain ? result.output : formatAgentOutputBlock(result.output, cancelled || failed));
		}
		if (result.sessionFile) {
			parts.push(`Session log: ${result.sessionFile}`);
		}
		// Append status of other running agents so the model has awareness
		const stillRunning = getRunningBackgroundAgents();
		if (stillRunning.length > 0) {
			const runningList = stillRunning.map((a) => `  ${a.agentId} (${a.agentType}): ${a.taskSummary}`).join("\n");
			parts.push(`Still running (${stillRunning.length}):\n${runningList}`);
		}
		const summary = parts.join("\n\n") || "(no output)";
		const status = cancelled ? "cancelled" : "completed";
		const message = {
			role: "user" as const,
			content: [
				{
					type: "text" as const,
					text: `<background-agent-complete>\nBackground agent ${agentId} (${result.agent}) ${status}.\n\n${summary}\n</background-agent-complete>`,
				},
			],
			timestamp: Date.now(),
		};
		if (cancelled) {
			// Cancelled by the user (single-agent stop, Esc, or the parent stop) — add to
			// context and render in chat, but do NOT trigger a response: the user chose to
			// stop this work, and waking the parent could relaunch it behind their back.
			// While the parent is busy (streaming, still persisting the run, retrying, or
			// compacting) the notice is deferred, so it can never split an assistant tool call
			// from its result.
			this._pendingCancellationNotices.push(message);
			try {
				this._flushPendingCancellationNotices();
			} catch (err) {
				log.warn(
					`[subagent] Failed to deliver cancellation message for agent ${agentId}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		} else {
			// Reset bg turn counter on delivery — parent gets fresh turns
			this._resetBgGuardrailState();

			// Normal completion — deliver and trigger a response
			// If the agent is already streaming, steer (injects after current tool calls)
			// instead of followUp (waits until agent would fully stop)
			if (automationTurn) {
				// Deliver at the settled boundary. A steer can miss the final queue poll,
				// and a prompt during retry/compaction can race the automatic continuation.
				if (!automationTurn.abort.signal.aborted) automationTurn.backgroundResults.push(message);
			} else if (this.agent.state.isStreaming) {
				this.agent.steer(message);
			} else {
				// Earlier deferred cancellation notices precede this completion in context.
				this._flushPendingCancellationNotices();
				// Fallback: if streaming started between the isStreaming check and this call, deliver as follow-up
				this.agent.prompt(message).catch((promptErr) => {
					log.warn(
						`[subagent] prompt() failed for background agent ${agentId}: ${promptErr instanceof Error ? promptErr.message : String(promptErr)}`,
					);
					try {
						this.agent.followUp(message);
					} catch (followUpErr) {
						log.error(
							`[subagent] followUp() also failed for background agent ${agentId}: ${followUpErr instanceof Error ? followUpErr.message : String(followUpErr)}. Background result lost.`,
						);
					}
				});
			}
		}
		// Emit status event AFTER delivery — non-critical UI update that shouldn't block result delivery
		try {
			this._emit({
				type: "background_agent_end",
				agentId,
				agentType: result.agent,
				success: !cancelled && result.exitCode === 0,
				cancelled,
				model: result.model,
				thinking: result.thinking,
				steps: result.steps,
				sessionFile: result.sessionFile,
			});
		} catch (emitErr) {
			log.warn(
				`[subagent] background_agent_end emit failed: ${emitErr instanceof Error ? emitErr.message : String(emitErr)}`,
			);
		} finally {
			automationTurn?.pendingBackgroundEnds.delete(agentId);
			automationTurn?.wake?.();
		}
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	/** Emit an event to all listeners */
	private _emit(event: AgentSessionEvent): void {
		for (const l of this._eventListeners) {
			l(event);
		}
	}

	/** Emit compaction completion and reject held input if no new context was installed. */
	private _emitAutoCompactionEnd(
		event: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>,
		compactionInstalled = false,
		settleHeldInputs = true,
	): void {
		this._autoCompactionEndGeneration = this._autoCompactionGeneration;
		const unsuccessful = !compactionInstalled;
		if (settleHeldInputs && unsuccessful) {
			this._rejectCompactionInputs(
				event.errorMessage
					? new Error(event.errorMessage)
					: event.aborted
						? new Error("Auto-compaction cancelled")
						: new Error("Auto-compaction produced no result"),
			);
		}
		const previousAllowInput = this._autoCompactionEndAllowInput;
		this._autoCompactionEndAllowInput = settleHeldInputs && unsuccessful;
		try {
			this._emit(event);
		} finally {
			this._autoCompactionEndAllowInput = previousAllowInput;
		}
	}

	// Track last assistant message for auto-compaction check
	private _lastAssistantMessage: AssistantMessage | undefined = undefined;

	/** Internal handler for agent events - shared by subscribe and reconnect */
	private _handleAgentEvent = (event: AgentEvent): void => {
		// Create the retry and recovery promises synchronously before queueing async processing.
		// Agent.emit() calls this handler synchronously, and prompt() calls _waitForAutomaticFollowUps()
		// as soon as agent.prompt() resolves. If they were created only inside _processAgentEvent, slow
		// earlier queued events can delay agent_end processing and prompt() can miss the in-flight
		// retry or context recovery.
		this._createRetryPromiseForAgentEnd(event);
		this._createRecoveryPromiseForAgentEnd(event);

		this._agentEventsInFlight++;
		this._agentEventQueue = this._agentEventQueue.then(
			() => this._processAgentEvent(event),
			() => {
				// Prior event failed — already warned by the .catch() below.
				// Swallow the old rejection and continue with the current event.
				return this._processAgentEvent(event);
			},
		);

		// Prevent unhandled rejection and warn once per error.
		// This fires for the CURRENT event's failure; the next event's rejection
		// handler above silently continues without re-warning.
		this._agentEventQueue.catch((err) => {
			// Automation returns transcript write failures to the host as evidence. Do not
			// steer a running model with a warning that starts another call on a broken transcript.
			const writeError = this._automationTurn?.writeError;
			if (writeError && writeError.cause === err) return;
			this.warnInSession(`Event queue error: ${err instanceof Error ? err.message : String(err)}`);
		});
	};

	/**
	 * Collect all resource diagnostics from a loader and surface them as a session warning.
	 * Used after both initial load (sdk.ts) and user-initiated reload.
	 */
	warnResourceDiagnostics(resourceLoader: ResourceLoader): void {
		const diagnostics: ResourceDiagnostic[] = [
			...resourceLoader.getSkills().diagnostics,
			...resourceLoader.getPrompts().diagnostics,
			...resourceLoader.getThemes().diagnostics,
			...resourceLoader.getContextDiagnostics(),
		];
		const extErrors = resourceLoader.getExtensions().errors;
		if (diagnostics.length === 0 && extErrors.length === 0) return;
		const lines = [
			...diagnostics.map((d) => `- [${d.type}] ${d.message}${d.path ? ` (${d.path})` : ""}`),
			...extErrors.map((e) => `- [error] Extension: ${e.path}: ${e.error}`),
		];
		this.warnInSession(`Resource loading issues:\n${lines.join("\n")}`);
	}

	/**
	 * Detect agentModels settings keys that reference agents which no longer exist
	 * (e.g. an upstream agent was renamed or removed) and surface a LOUD warning.
	 *
	 * Such keys are silently ignored during resolution — getAgentModelsForAgent
	 * never matches them — so without this check a stale override would vanish
	 * with no signal to the user. The agent-name keys must match exactly how
	 * discoverAgentTypes keys agents (case-sensitive, e.g. "Explore"), which is
	 * the same lookup getAgentModelsForAgent uses.
	 */
	warnStaleAgentModelKeys(): void {
		const configured = Object.keys(this.settingsManager?.getAgentModels() ?? {});
		if (configured.length === 0) return;

		const discovered = discoverAgentTypes(this._cwd);
		const staleKeys = configured.filter((key) => !discovered.has(key));
		if (staleKeys.length === 0) return;

		this.warnInSession(
			`agentModels settings reference unknown agent(s): ${staleKeys.join(", ")}. ` +
				"These overrides will be ignored. Check for typos or renamed/removed agents.",
		);
	}

	/**
	 * Surface a warning in the session so both the human and the AI agent can see it.
	 * During streaming: steers the warning as a user message into the conversation.
	 * Between turns: queues for delivery with the next user prompt.
	 */
	warnInSession(message: string, options?: { informational?: boolean }): void {
		const suffix = options?.informational
			? " Note this for context but do not interrupt the current task to discuss it."
			: " Inform the user about this issue and ask how they would like to proceed.";
		const warningContent = `[System Warning] ${message}${suffix}`;
		const warningMessage: CustomMessage = {
			role: "custom",
			customType: "system_warning",
			content: warningContent,
			display: true,
			timestamp: Date.now(),
		};
		if (this.isStreaming) {
			this.agent.steer(warningMessage);
		} else {
			this._pendingNextTurnMessages.push(warningMessage);
		}
	}

	private _createRetryPromiseForAgentEnd(event: AgentEvent): void {
		if (event.type !== "agent_end" || this._retryPromise) {
			return;
		}

		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) {
			return;
		}

		const lastAssistant = this._findLastAssistantInMessages(event.messages);
		if (!lastAssistant || !this._isRetryableError(lastAssistant)) {
			return;
		}

		this._retryPromise = new Promise((resolve) => {
			this._retryResolve = resolve;
		});
	}

	/**
	 * Like the retry promise, created synchronously so prompt() cannot resolve between an error run's
	 * agent_end and the automatic continuation that context recovery may schedule while processing it.
	 * Resolved once a processed agent_end schedules no continuation, or when a continuation cannot start.
	 */
	private _createRecoveryPromiseForAgentEnd(event: AgentEvent): void {
		if (event.type !== "agent_end" || this._recoveryPromise) {
			return;
		}

		const lastAssistant = this._findLastAssistantInMessages(event.messages);
		if (lastAssistant?.stopReason !== "error") {
			return;
		}

		this._recoveryPromise = new Promise((resolve) => {
			this._recoveryResolve = resolve;
		});
	}

	private _findLastAssistantInMessages(messages: AgentMessage[]): AssistantMessage | undefined {
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message.role === "assistant") {
				return message as AssistantMessage;
			}
		}
		return undefined;
	}

	private async _processAgentEvent(event: AgentEvent): Promise<void> {
		// The finally runs inline: an extra async wrapper here would add microtask hops to every
		// queued event and delay event delivery relative to prompt() resolution.
		const automaticContinuationsBefore = this._automaticContinuations;
		try {
			// When a user message starts, check if it's from either queue and remove it BEFORE emitting
			// This ensures the UI sees the updated queue state
			if (event.type === "message_start" && event.message.role === "user") {
				this._overflowRecoveryAttempted = false;
				const messageText = this._getUserMessageText(event.message);
				if (messageText) {
					// Check steering queue first
					const steeringIndex = this._steeringMessages.findIndex((message) => message.text === messageText);
					if (steeringIndex !== -1) {
						this._steeringMessages.splice(steeringIndex, 1);
					} else {
						// Check follow-up queue
						const followUpIndex = this._followUpMessages.findIndex((message) => message.text === messageText);
						if (followUpIndex !== -1) {
							this._followUpMessages.splice(followUpIndex, 1);
						}
					}
				}
			}

			// Emit to extensions first
			await this._emitExtensionEvent(event);

			// Notify all listeners
			this._emit(event);

			// Keep a small, mode-independent rolling context for the headless arbiter.
			if (event.type === "message_end") {
				this._dispatchArbiter.onMessageEnd(event.message);
			} else if (event.type === "tool_execution_end") {
				this._dispatchArbiter.onToolEnd({
					toolName: event.toolName,
					isError: event.isError,
					result: event.result,
				});
			}

			// Handle session persistence
			if (event.type === "message_end") {
				try {
					if (event.message.role === "custom") {
						this.sessionManager.appendCustomMessageEntry(
							event.message.customType,
							event.message.content,
							event.message.display,
							event.message.details,
						);
					} else if (
						event.message.role === "user" ||
						event.message.role === "assistant" ||
						event.message.role === "toolResult"
					) {
						this.sessionManager.appendMessage(event.message);
					}
				} catch (error) {
					// Later events can recover the queue, but they cannot make this reply durable.
					if (this._automationTurn) {
						this._automationTurn.writeError ??= new Error(
							`Could not save the automation transcript: ${error instanceof Error ? error.message : String(error)}`,
							{ cause: error },
						);
					}
					throw error;
				}
				// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

				// Track assistant message for auto-compaction (checked on agent_end)
				if (event.message.role === "assistant") {
					this._lastAssistantMessage = event.message;

					const assistantMsg = event.message as AssistantMessage;
					if (assistantMsg.stopReason !== "error") {
						this._overflowRecoveryAttempted = false;
					}

					// Reset retry counter immediately on successful assistant response
					// This prevents accumulation across multiple LLM calls within a turn
					if (assistantMsg.stopReason !== "error" && this._retryAttempt > 0) {
						this._emit({
							type: "auto_retry_end",
							success: true,
							attempt: this._retryAttempt,
						});
						this._retryAttempt = 0;
					}

					const durationMs = assistantMsg.durationMs ?? 0;
					if (
						assistantMsg.stopReason !== "error" &&
						assistantMsg.stopReason !== "aborted" &&
						assistantMsg.usage.output > 0 &&
						durationMs >= MIN_PERFORMANCE_DURATION_MS
					) {
						this.performanceTracker.record({
							timestamp: new Date().toISOString(),
							sessionId: this.sessionId,
							provider: assistantMsg.provider,
							modelId: assistantMsg.model,
							outputTokens: assistantMsg.usage.output,
							durationMs,
							tps: (assistantMsg.usage.output * 1000) / durationMs,
						});
					}
				}
			}

			// Check auto-retry and auto-compaction after agent completes
			if (event.type === "agent_end") {
				if (this._lastAssistantMessage) {
					const msg = this._lastAssistantMessage;
					this._lastAssistantMessage = undefined;

					// Check for retryable errors first (overloaded, rate limit, server errors)
					if (this._isRetryableError(msg)) {
						const didRetry = await this._handleRetryableError(msg);
						// Retry was initiated, don't proceed to compaction. Deferred cancellation
						// notices stay held while the retry is pending (isRetrying) and are delivered
						// after the retried run's agent_end.
						if (didRetry) return;
					}

					// A retried request that ended in an error which is not retried (for example a
					// safety refusal) still closes the retry cycle, so consumers tracking
					// auto_retry_start do not wait for a retry that will never come.
					if (this._retryAttempt > 0) {
						this._emit({
							type: "auto_retry_end",
							success: false,
							attempt: this._retryAttempt,
							finalError: msg.errorMessage,
						});
						this._retryAttempt = 0;
					}

					this._resolveRetry();
					await this._checkCompaction(msg);
				}
				// Deferred cancellation notices are delivered in the finally below once this
				// agent_end has finished processing (after any retry decision or compaction above).
			}
		} finally {
			this._agentEventsInFlight--;
			// Context recovery ends at the first agent_end whose processing schedules no continuation,
			// including one whose processing threw. A backoff retry is tracked by the retry promise.
			if (event.type === "agent_end" && this._automaticContinuations === automaticContinuationsBefore) {
				this._resolveRecovery();
			}
			// This event is handled and persisted. If the parent is now idle, deliver cancellation
			// notices deferred while it was busy. After a run's final agent_end, that places them
			// after everything the run persisted.
			this._flushPendingCancellationNotices();
		}
	}

	/** Resolve the pending context recovery promise */
	private _resolveRecovery(): void {
		if (this._recoveryResolve) {
			this._recoveryResolve();
			this._recoveryResolve = undefined;
			this._recoveryPromise = undefined;
		}
	}

	/**
	 * Settle recovery only after any active run and its queued agent events reach a
	 * completion boundary. `isStreaming` alone is cleared before the session has
	 * finished processing the corresponding `agent_end` event.
	 */
	private _resolveRecoveryAfterAgentEvents(): void {
		const settle = () => {
			if (!this.isStreaming && this._agentEventsInFlight === 0 && !this._hasPendingAutomaticContinuation()) {
				this._resolveRecovery();
			}
		};
		if (this.isStreaming || this._agentEventsInFlight > 0) {
			const eventQueue = this._agentEventQueue;
			void eventQueue.then(settle, settle);
			return;
		}
		settle();
	}

	/** Restore ordinary queue ordering after a cancelled or failed compaction handoff. */
	private _clearCompactionOrderingWhenIdle(): void {
		const generation = this._autoCompactionGeneration;
		const clear = () => {
			if (generation !== this._autoCompactionGeneration) return;
			if (
				this._compactionInputHoldActive ||
				this._compactionInputDraining ||
				this._compactionInputDrainPromise ||
				this.isStreaming ||
				this._agentEventsInFlight > 0
			) {
				return;
			}
			this.agent.clearQueuedMessageOrdering();
		};
		const drain = this._compactionInputDrainPromise;
		if (drain || this.isStreaming || this._agentEventsInFlight > 0) {
			const waits: Promise<unknown>[] = [this.agent.waitForIdle(), this._agentEventQueue];
			if (drain) waits.push(drain);
			void Promise.allSettled(waits).then(clear, clear);
			return;
		}
		clear();
	}

	/**
	 * Continue the agent after an automatic compaction or a K3 context-tier upgrade. During context
	 * recovery, prompt() keeps waiting until the continued run's agent_end is processed; if the
	 * continuation cannot start, recovery ends here.
	 */
	private _scheduleAutomaticContinuation(
		failurePrefix: string,
		getHeldInputDrain?: () => Promise<boolean> | undefined,
		compaction = false,
	): void {
		this._automaticContinuations++;
		const autoCompactionGeneration = this._autoCompactionGeneration;
		const isCurrent = () => autoCompactionGeneration === this._autoCompactionGeneration;
		const handoff: AutomaticContinuationHandoff = { started: false, cancelled: false, compaction };
		const settle = () => {
			this._automaticContinuationHandoffs.delete(handoff);
		};
		const handleError = (err: unknown) => {
			settle();
			this._resolveRecovery();
			this.warnInSession(`${failurePrefix}: ${err instanceof Error ? err.message : String(err)}`);
		};
		const runContinuation = () => {
			if (handoff.cancelled || !isCurrent()) {
				settle();
				return;
			}
			// A released prompt or another active run owns the continuation. Leave
			// recovery pending so that run's agent_end can settle it, without warning
			// or steering a session-visible message into the live turn.
			if (this.agent.state.isStreaming) {
				settle();
				return;
			}
			handoff.started = true;
			try {
				const continuation = this.agent.continue();
				void continuation.then(
					() => settle(),
					(err) => handleError(err),
				);
			} catch (err) {
				handleError(err);
			}
		};
		const timer = setTimeout(() => {
			this._automaticContinuationTimers.delete(timer);
			if (handoff.cancelled || !isCurrent()) {
				settle();
				return;
			}
			let heldInputDrain: Promise<boolean> | undefined;
			try {
				heldInputDrain = getHeldInputDrain?.();
			} catch (err) {
				handleError(err);
				return;
			}
			if (heldInputDrain) {
				// The held input may still be preparing, or may already have finished.
				// Its dispatch result determines whether a separate continuation is needed.
				void heldInputDrain.then(
					(startedRun) => {
						if (!startedRun) runContinuation();
						else settle();
					},
					() => runContinuation(),
				);
				return;
			}
			runContinuation();
		}, 100);
		handoff.timer = timer;
		this._automaticContinuationTimers.add(timer);
		this._automaticContinuationHandoffs.add(handoff);
	}

	/** Start delivery for queue-only input released into an idle compacted agent. */
	private _continueAfterCompactionInput(): void {
		if (this.agent.state.isStreaming) return;
		const handoff: AutomaticContinuationHandoff = { started: true, cancelled: false, compaction: true };
		this._automaticContinuationHandoffs.add(handoff);
		this._automaticContinuations++;
		const settle = () => {
			this._automaticContinuationHandoffs.delete(handoff);
		};
		const handleError = (err: unknown) => {
			settle();
			if (this.agent.state.isStreaming) return;
			this._resolveRecovery();
			this.warnInSession(
				`Agent failed to continue after compaction: ${err instanceof Error ? err.message : String(err)}`,
			);
		};
		try {
			const continuation = this.agent.continue();
			void continuation.then(settle, handleError);
		} catch (err) {
			handleError(err);
		}
	}

	/** Resolve the pending retry promise */
	private _resolveRetry(): void {
		if (this._retryResolve) {
			this._retryResolve();
			this._retryResolve = undefined;
			this._retryPromise = undefined;
		}
	}

	/** Extract text content from a message */
	private _getUserMessageText(message: Message): string {
		if (message.role !== "user") return "";
		const content = message.content;
		if (typeof content === "string") return content;
		const textBlocks = content.filter((c) => c.type === "text");
		return textBlocks.map((c) => (c as TextContent).text).join("");
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	/** Emit extension events based on agent events */
	private async _emitExtensionEvent(event: AgentEvent): Promise<void> {
		// The runner is created unconditionally (so built-in tools like ask_user
		// always have a UI context). When no extensions are loaded there are no
		// handlers to invoke — return synchronously to avoid inserting an extra
		// await tick per event, which would otherwise delay the final agent_end
		// emission past when prompt() resolves.
		if (!this._extensionRunner || !this._extensionRunner.hasExtensions) return;

		if (event.type === "agent_start") {
			this._turnIndex = 0;
			await this._extensionRunner.emit({ type: "agent_start" });
		} else if (event.type === "agent_end") {
			await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "turn_end") {
			const extensionEvent: TurnEndEvent = {
				type: "turn_end",
				turnIndex: this._turnIndex,
				message: event.message,
				toolResults: event.toolResults,
			};
			await this._extensionRunner.emit(extensionEvent);
			this._turnIndex++;
		} else if (event.type === "message_start") {
			const extensionEvent: MessageStartEvent = {
				type: "message_start",
				message: event.message,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_update") {
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: event.message,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "stream_retry") {
			const extensionEvent: StreamRetryEvent = {
				type: "stream_retry",
				attempt: event.attempt,
				maxAttempts: event.maxAttempts,
				error: event.error,
				discardedPartial: event.discardedPartial,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "length_retry") {
			const extensionEvent: LengthRetryEvent = {
				type: "length_retry",
				attempt: event.attempt,
				maxAttempts: event.maxAttempts,
				maxTokens: event.maxTokens,
				discardedPartial: event.discardedPartial,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
			};
			await this._extensionRunner.emit(extensionEvent);
		}
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		this._eventListeners.push(listener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	/**
	 * Temporarily disconnect from agent events.
	 * User listeners are preserved and will receive events again after resubscribe().
	 * Used internally during operations that need to pause event processing.
	 */
	private _disconnectFromAgent(): void {
		if (this._unsubscribeAgent) {
			this._unsubscribeAgent();
			this._unsubscribeAgent = undefined;
		}
		// Clean up guardrail subscriptions (Layer B sentinel + Layer D counter)
		this._unsubscribeGuardrailSentinel?.();
		this._unsubscribeGuardrailSentinel = undefined;
		this._unsubscribeGuardrailCounter?.();
		this._unsubscribeGuardrailCounter = undefined;
		// Clear callbacks so the agent doesn't hold a reference to a disconnected session.
		this.agent.setShouldContinue(undefined);
		this.agent.setBeforeLlmCall(undefined);
	}

	/**
	 * Reconnect to agent events after _disconnectFromAgent().
	 * Preserves all existing listeners.
	 */
	private _reconnectToAgent(): void {
		if (this._unsubscribeAgent) return; // Already connected
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
		this._installBackgroundAgentGuardrails();
		this._installMidTurnCompactionHook();
	}

	/**
	 * Remove all listeners and disconnect from agent.
	 * Call this when completely done with the session.
	 */
	dispose(): void {
		this.invalidateAutomationDraft();
		this._automationTurn?.abort.abort();
		this._disconnectFromAgent();
		if (this._ownsPerformanceTracker) {
			this.performanceTracker.dispose();
		}
		this._eventListeners = [];
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Effective runtime working directory used by tools, resources, and project discovery. */
	get cwd(): string {
		return this._cwd;
	}

	/** Current session task list (read-only) */
	get tasks(): readonly SessionTask[] {
		return this._tasks;
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		return this.agent.state.model;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/** Whether agent is currently streaming a response */
	get isStreaming(): boolean {
		return this.agent.state.isStreaming;
	}

	/** Current effective system prompt (includes any per-turn extension modifications) */
	get systemPrompt(): string {
		return this.agent.state.systemPrompt;
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._retryAttempt;
	}

	/**
	 * Get the names of currently active tools.
	 * Returns the names of tools currently set on the agent.
	 */
	getActiveToolNames(): string[] {
		return this.agent.state.tools.map((t) => t.name);
	}

	/**
	 * Get all configured tools with name, description, parameter schema, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		return Array.from(this._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			sourceInfo,
		}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}

	private _isToolDisabled(name: string): boolean {
		return this._subagentsDisabledBySetting && name === "subagent";
	}

	private _assertAutomationToolsAvailable(names: readonly string[]): void {
		for (const name of names) {
			if (!this._toolRegistry.has(name)) throw new Error(`Unknown automation tool in target session: ${name}`);
			if (this._isToolDisabled(name)) throw new Error(`Automation tool is disabled in target session: ${name}`);
		}
	}

	/**
	 * Set active tools by name.
	 * Ordinary sessions ignore unknown names; unattended automation requires its exact grant.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		const tools: AgentTool[] = [];
		const validToolNames: string[] = [];
		const names = this._automation?.restrictsTools ? [...this._automation.toolNames] : [...toolNames];
		if (this._automation?.restrictsTools) {
			try {
				this._assertAutomationToolsAvailable(names);
			} catch (error) {
				// A refresh can remove a grant. Do not retain stale callable tools or apply a partial grant.
				this.agent.setTools([]);
				throw error;
			}
		}
		// A setup chat never loses the setup-only tools; every other tool stays selectable.
		if (this._automation?.role === "setup") {
			for (const name of automationSetupToolNames) {
				if (!names.includes(name)) names.push(name);
			}
		}
		if (this._automation?.role === "guard") names.push(...automationDecisionToolNames);
		for (const name of names) {
			if (this._isToolDisabled(name)) continue;
			const tool = this._toolRegistry.get(name);
			if (tool) {
				tools.push(tool);
				validToolNames.push(name);
			}
		}
		this.agent.setTools(tools);

		// Rebuild base system prompt with new tool set
		this._baseSystemPrompt = this._rebuildSystemPrompt(validToolNames);
		this.agent.setSystemPrompt(this._baseSystemPrompt);
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		return (
			this._autoCompactionAbortController !== undefined ||
			this._compactionInputDraining ||
			this._compactionAbortController !== undefined ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/** True while the session-owned auto-compaction input handoff is active. */
	get isAutoCompactionInProgress(): boolean {
		return this._autoCompactionAbortController !== undefined || this._compactionInputDraining;
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.getSteeringMode();
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.getFollowUpMode();
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/**
	 * UI surface this session was launched for (e.g. "tui", "rpc", "dashboard",
	 * "agent", "cli"), from the --ui flag or the mode-based default.
	 */
	get uiType(): string | undefined {
		return this._uiType;
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	/** Get skills filtered by the current UI type */
	getFilteredSkills(): import("./skills.js").Skill[] {
		const allSkills = this._resourceLoader.getSkills().skills;
		if (!this._uiType) return allSkills;
		return allSkills.filter((s) => !s.ui || s.ui === this._uiType);
	}

	/** @deprecated Use getFilteredSkills() instead */
	private _getFilteredSkills(): import("./skills.js").Skill[] {
		return this.getFilteredSkills();
	}

	private _resolveModelPromptSettings(model: Model<any> | undefined): ModelPromptSettings | undefined {
		if (!model) return undefined;

		const modelRef = `${model.provider}/${model.id}`;
		const modelsJsonSettings = this._modelRegistry.getModelPromptSettings(model.provider, model.id);
		const settingsJsonSettings = this.settingsManager.getModelPromptSettings(model.provider, model.id);
		if (modelsJsonSettings && settingsJsonSettings) {
			throw new Error(
				`System prompt behavior for ${modelRef} is configured in both models.json and settings.json; remove one source`,
			);
		}
		return modelsJsonSettings ?? settingsJsonSettings;
	}

	private _rebuildSystemPrompt(toolNames: string[]): string {
		const validToolNames = toolNames.filter((name) => this._toolRegistry.has(name));
		const toolSnippets: Record<string, string> = {};
		const promptGuidelines: string[] = [];
		for (const name of validToolNames) {
			const snippet = this._toolPromptSnippets.get(name);
			if (snippet) {
				toolSnippets[name] = snippet;
			}

			const toolGuidelines = this._toolPromptGuidelines.get(name);
			if (toolGuidelines) {
				promptGuidelines.push(...toolGuidelines);
			}
		}

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const modelPromptSettings = this._resolveModelPromptSettings(this.model);
		const customPrompt = loaderSystemPrompt ?? modelPromptSettings?.systemPrompt;
		const appendPromptParts = [...loaderAppendSystemPrompt];
		if (modelPromptSettings?.appendSystemPrompt) {
			appendPromptParts.push(modelPromptSettings.appendSystemPrompt);
		}
		const appendSystemPrompt = appendPromptParts.length > 0 ? appendPromptParts.join("\n\n") : undefined;
		const loadedSkills = this._getFilteredSkills();
		const loadedContextFiles = this._resourceLoader.getAgentsFiles().agentsFiles;
		const memoryIndexes = this._resourceLoader.getMemoryIndexes();

		const base = buildSystemPrompt({
			cwd: this._cwd,
			skills: loadedSkills,
			contextFiles: loadedContextFiles,
			memoryIndexes,
			customPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			toolSnippets,
			promptGuidelines,
			uiType: this._uiType,
			gitRepoState: this._gitRepoState,
			currentModel: this.model ? { provider: this.model.provider, id: this.model.id } : undefined,
			subagentsDisabled: this._subagentsDisabledBySetting,
		});
		return this._automation ? `${base}\n\n${this._automation.prompt}` : base;
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	private _automation?: Automation;
	/** Set before extensions start, so startup dialogs of an unattended role never wait for a person. */
	private _unattendedRole?: "orchestrator" | "guard";
	private _configuringAutomation = false;
	private _promptsInFlight = 0;

	get automationRole(): AutomationRoleOptions["role"] | undefined {
		return this._automation?.role;
	}

	/**
	 * Mark this session as an Orchestrator or Guard before `bindExtensions()` emits `session_start`.
	 * Every dialog from then on resolves at once with no answer and is reported to the Guard with the
	 * role's first turn. `configureAutomation()` must later configure the same role.
	 */
	prepareUnattendedRole(role: "orchestrator" | "guard"): void {
		if (this._automation || this._unattendedRole) throw new Error("Automation role already set");
		this._unattendedRole = role;
		if (this._extensionRunner) this._bindExtensionUIContext(this._extensionRunner);
	}

	invalidateAutomationDraft(): void {
		this._automation?.invalidateDraft();
	}

	/**
	 * A role needs a new conversation with no work in progress. Startup context is not a
	 * conversation: resource warnings and extension messages from `session_start` stay queued
	 * or saved and reach the model with the first automation prompt, as in any other session.
	 */
	private _assertIdleForAutomation(resuming = false): void {
		if (
			(!resuming && this.messages.some((message) => message.role !== "custom")) ||
			this._promptsInFlight ||
			this.isStreaming ||
			this.isRetrying ||
			this.isCompacting ||
			this.isBashRunning ||
			this._automationTurn ||
			this._agentEventsInFlight ||
			this._recoveryPromise ||
			this.pendingMessageCount ||
			this._pendingBashMessages.length
		) {
			throw new Error("Automation requires a fresh idle session");
		}
		this._assertNoOutstandingAutomationWork();
	}

	async configureAutomation(
		options: ConfigureAutomationOptions,
		onApproved: (draft: AutomationDraft) => void,
	): Promise<void> {
		if (this._automation || this._configuringAutomation)
			throw new Error("Automation already configured or configuring");
		if (this._unattendedRole && options.role !== this._unattendedRole) {
			throw new Error(`This session started as the automation ${this._unattendedRole}, not the ${options.role}`);
		}
		const resuming = options.resumeSessionId !== undefined;
		if (resuming && (!this.sessionFile || options.resumeSessionId !== this.sessionId)) {
			throw new Error("Automation resume requires the recorded session");
		}
		this._assertIdleForAutomation(resuming);
		this._configuringAutomation = true;
		try {
			const automation = new Automation(options, this._modelRegistry, () => this.sessionId, onApproved);
			const sessionId = this.sessionId;
			if (options.role !== "setup") {
				const model = await resolveAutomationModel(this._modelRegistry, options);
				this._assertIdleForAutomation(resuming);
				if (sessionId !== this.sessionId) throw new Error("Session changed during automation configuration");
				this._assertAutomationToolsAvailable(automation.toolNames);
				this._validateModelPromptSettings(model);
				const level = clampThinkingLevel(model, this._getThinkingLevelForModelSwitch());
				this.agent.setModel(this._applyContextTier(model));
				this._refreshThinkingDisplay(model);
				this.sessionManager.appendModelChange(model.provider, model.id);
				this.agent.setThinkingLevel(level);
				this.sessionManager.appendThinkingLevelChange(level);
			}
			this._automation = automation;
			if (this._extensionRunner) this._bindExtensionUIContext(this._extensionRunner);
			if (automation.role === "orchestrator") {
				this.setActiveToolsByName([...automation.toolNames]);
			} else {
				this._refreshToolRegistry();
			}
		} finally {
			this._configuringAutomation = false;
		}
	}

	private _automationTurn?: {
		abort: AbortController;
		backgroundResults: UserMessage[];
		pendingBackgroundEnds: Set<string>;
		wake?: () => void;
		writeError?: Error;
		decision?: AutomationDecision;
		nudge?: boolean;
		/** Set by a dialog; stops the agent loop before its next model request. */
		inputRequested?: boolean;
	};
	/** Dialogs an unattended role opened since the last automation turn result. */
	private _inputRequests: AutomationInputRequest[] = [];

	/** Run a foreground automation command through the last automatic continuation. */
	async automationTurn(message: string, feedback = false, nudge = false): Promise<AutomationTurnResult> {
		if (nudge && this.automationRole !== "guard") throw new Error("Only a guard review can receive a nudge");
		if (
			this._automationTurn ||
			this._configuringAutomation ||
			this._promptsInFlight ||
			this.isStreaming ||
			this.isCompacting ||
			this.isRetrying ||
			this.isBashRunning ||
			this._recoveryPromise ||
			this._agentEventsInFlight
		) {
			throw new Error("Cannot start automation turn while a turn is in progress");
		}
		this._assertNoOutstandingAutomationWork();
		if (this._automation?.restrictsTools) this._assertAutomationToolsAvailable(this._automation.toolNames);

		let assistant: AssistantMessage | undefined;
		let failure: string | undefined;
		const unsubscribe = this.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "assistant") {
				assistant = event.message;
			} else if (event.type === "agent_end") {
				// Read only this turn's messages, even when persistence fails. Agent_end
				// can also carry a synthetic error with no matching message_end.
				const last = this._findLastAssistantInMessages(event.messages);
				if (last?.stopReason === "error" || last?.stopReason === "aborted") assistant ??= last;
				// An exception before message_end (e.g. resolving credentials) can
				// arm the retry promise from agent_end's synthetic error alone. With
				// no processed assistant, no retry handler will run to release it.
				if (!this._lastAssistantMessage) this._resolveRetry();
				// Ordinary prompt tracks recovery after errors. For this command, also
				// cover the timer gap if threshold compaction schedules a continuation
				// after a successful run. agent_end's finally owns resolution in both cases.
				this._recoveryPromise ??= new Promise((resolve) => {
					this._recoveryResolve = resolve;
				});
			} else if (event.type === "auto_compaction_end") {
				if (event.aborted || event.errorMessage !== undefined || !event.result) {
					failure = event.errorMessage || (event.aborted ? "Compaction aborted" : "Compaction produced no result");
				}
				if (event.willRetry) assistant = undefined;
			}
		});
		const turn: NonNullable<AgentSession["_automationTurn"]> = {
			abort: new AbortController(),
			backgroundResults: [],
			pendingBackgroundEnds: new Set(),
			nudge,
		};
		const signal = turn.abort.signal;
		const interrupted = new Promise<never>((_resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
		this._automationTurn = turn;
		// Report every unanswered dialog once, including any opened between turns.
		const inputRequests = () => {
			const requests = this._inputRequests.splice(0);
			return requests.length ? { inputRequests: requests } : {};
		};
		const settle = async () => {
			const prompt = async (send: () => Promise<void>) => {
				try {
					await send();
				} catch (err) {
					failure = err instanceof Error ? err.message : String(err);
				}
			};
			const input = feedback
				? `Instructions from the Guard\n\n${message}`
				: nudge && this.messages.some((item) => item.role === "user")
					? "Resume the current Guard review."
					: message;
			await prompt(() =>
				this.prompt(input, {
					source: "rpc",
					expandPromptTemplates: false,
				}),
			);
			for (;;) {
				// Processing agent_end can itself start more work. Drain to a fixed point.
				await this.agent.waitForIdle();
				await this._agentEventQueue;
				await this._waitForAutomaticFollowUps();
				signal.throwIfAborted();
				if (this.isStreaming || this._agentEventsInFlight || this._recoveryPromise || this.isRetrying) continue;
				// The host closes a decided review, including any remaining background work.
				if (turn.decision) return { decision: turn.decision, ...inputRequests() };
				this._flushPendingCancellationNotices();

				if (turn.backgroundResults.length) {
					assistant = undefined;
					// The loop stopped for a dialog; new background results start a fresh run.
					turn.inputRequested = false;
					await prompt(() => this.agent.prompt(turn.backgroundResults.splice(0)));
					continue;
				}
				// Arm the waiter before reading the shared registry. Cancellation changes
				// the registry before delivery, so also wait for this turn's pending end events.
				const next = Promise.withResolvers<void>();
				turn.wake = next.resolve;
				const running = getRunningBackgroundAgents().length || turn.pendingBackgroundEnds.size;
				if (turn.backgroundResults.length) continue;
				if (!running) break;
				await next.promise;
				turn.wake = undefined;
			}

			const text = assistant?.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join("");
			const error =
				turn.writeError?.message ??
				failure ??
				(assistant?.stopReason === "error" || assistant?.stopReason === "aborted"
					? assistant.errorMessage || `Automation turn ${assistant.stopReason}`
					: undefined);
			return { text: text || undefined, error, ...inputRequests() };
		};
		try {
			return await Promise.race([settle(), interrupted]);
		} catch (error) {
			throw turn.writeError ?? error;
		} finally {
			unsubscribe();
			turn.wake?.();
			this._automationTurn = undefined;
		}
	}

	private _assertNoOutstandingAutomationWork(): void {
		if (getRunningBackgroundAgents().length || this._pendingCancellationNotices.length) {
			throw new Error("Automation turn has outstanding background work");
		}
		if (this.agent.hasQueuedMessages()) throw new Error("Automation turn has undelivered queued messages");
	}

	/** Create an input reservation synchronously, before any extension or credential await. */
	private _createCompactionInput(
		text: string,
		images: ImageContent[] | undefined,
		options: PromptOptions | undefined,
		prepared = true,
		queueOnly = false,
	): HeldCompactionInput {
		const done = Promise.withResolvers<void>();
		const dispatch = Promise.withResolvers<void>();
		const entry: HeldCompactionInput = {
			id: ++this._nextCompactionInputId,
			compactionGeneration: this._autoCompactionGeneration,
			text,
			images: images ? [...images] : undefined,
			options: options ? { ...options } : undefined,
			done: done.promise,
			resolveDone: done.resolve,
			rejectDone: done.reject,
			dispatch: dispatch.promise,
			resolveDispatch: dispatch.resolve,
			rejectDispatch: dispatch.reject,
			dispatched: false,
			dispatchStarted: false,
			startedRun: false,
			prepared,
			beforeAgentStartPrepared: false,
			queueOnly,
			allowFailedCompactionEnd: this._autoCompactionEndAllowInput && queueOnly,
			state: "preparing",
			operation: 0,
			superseded: false,
			preparationDone: Promise.resolve(),
			resolvePreparation: () => undefined,
		};
		this._compactionInputEntries.set(entry.id, entry);
		// Keep observers on both internal promises. Callers still receive the original
		// rejection, while a failed compaction cannot create an unhandled rejection.
		void entry.dispatch.catch(() => undefined);
		void entry.done.catch(() => undefined);
		return entry;
	}

	/** Insert a reservation by arrival id, including an earlier prompt that was still preparing. */
	private _enqueueCompactionInput(entry: HeldCompactionInput, supersede = true): void {
		if (entry.state === "settled" || entry.state === "cancelled") return;
		if (this._compactionInputQueue.includes(entry)) return;
		entry.state = "held";
		if (supersede) entry.superseded = true;
		const nextIndex = this._compactionInputQueue.findIndex((queued) => queued.id > entry.id);
		if (nextIndex === -1) this._compactionInputQueue.push(entry);
		else this._compactionInputQueue.splice(nextIndex, 0, entry);
	}

	/** Queue an input created by a legacy (streaming-origin) prompt path. */
	private _holdCompactionInput(
		text: string,
		images: ImageContent[] | undefined,
		options: PromptOptions | undefined,
	): Promise<void> {
		const entry = this._createCompactionInput(text, images, options);
		this._enqueueCompactionInput(entry);
		return entry.done;
	}

	/** Move an already-preparing reservation into the hold without creating a second caller promise. */
	private _holdExistingCompactionInput(entry: HeldCompactionInput, operation?: CompactionInputOperation): void {
		// Release a drain waiting for this operation's preparation, but do not
		// allocate the next operation id here; the drain does that after waiting.
		if (operation) operation.resolvePreparation();
		else entry.resolvePreparation();
		entry.superseded = true;
		this._enqueueCompactionInput(entry);
	}

	/** Enroll every idle-origin, not-yet-dispatched input when compaction begins. */
	private _beginCompactionInputHold(): void {
		this._compactionInputHoldActive = true;
		// Preserve the arrival order of any agent-level input that predates the hold.
		this.agent.markQueuedMessagesOrdered();
		for (const entry of [...this._compactionInputEntries.values()]) {
			if (entry.state === "settled" || entry.state === "cancelled") continue;
			if (entry.dispatchStarted || entry.dispatched) {
				// The original prompt/agent run already owns its abort settlement path.
				continue;
			}
			entry.compactionGeneration = this._autoCompactionGeneration;
			if (entry.state !== "preparing") continue;
			// Let an already-running input hook reach its hold checkpoint. It will
			// prepare the entry once, then hand it to the drain instead of running the
			// extension hook a second time. It is not yet handed to the agent, so an
			// abort must reject it rather than silently settling its caller.
			this._enqueueCompactionInput(entry, false);
		}
	}

	private _isCompactionInputOperationActive(operation: CompactionInputOperation | undefined): boolean {
		return !operation || (operation.entry.operation === operation.id && !operation.entry.superseded);
	}

	/** Redirect an older operation to the hold as soon as it reaches a safe checkpoint. */
	private _holdOperationForCompaction(operation: CompactionInputOperation | undefined): boolean {
		if (!operation || operation.entry.allowFailedCompactionEnd) return false;
		const ownsCurrentDrain =
			operation.drainGeneration !== undefined && operation.drainGeneration === this._compactionInputDrainGeneration;
		if (this._compactionInputDraining) {
			if (ownsCurrentDrain) return false;
			// The compaction finally block clears the hold before the drain finishes.
			// Older operations must still rejoin that drain rather than dispatching
			// against the newly installed context out of arrival order.
			this._holdExistingCompactionInput(operation.entry, operation);
			return true;
		}
		if (!this._compactionInputHoldActive) return false;
		this._holdExistingCompactionInput(operation.entry, operation);
		return true;
	}

	/**
	 * Start one preparation attempt for a reservation. A held entry may first wait for
	 * the older attempt to stop, preventing duplicate extension hooks or dispatch.
	 */
	private _startCompactionInputOperation(entry: HeldCompactionInput, held = false, drainGeneration?: number): void {
		const previousPreparation = entry.preparationDone;
		const previousOperationId = entry.operation;
		// An idle-origin operation may still be in its first input hook. Wait for
		// that operation to reach a hold/dispatch checkpoint before activating this
		// one; allocating its id early would invalidate the hook and duplicate it.
		const waitForPrevious = held && previousOperationId > 0;
		const id = previousOperationId + 1;
		const preparation = Promise.withResolvers<void>();
		const operation: CompactionInputOperation = {
			entry,
			id,
			resolvePreparation: preparation.resolve,
			drainGeneration,
		};
		const activate = (): boolean => {
			if (entry.state === "cancelled" || entry.state === "settled") return false;
			if (entry.dispatched || entry.dispatchStarted) return false;
			entry.operation = id;
			entry.superseded = false;
			entry.state = "preparing";
			entry.preparationDone = preparation.promise;
			entry.resolvePreparation = preparation.resolve;
			return true;
		};
		if (!waitForPrevious) activate();
		const onDispatch = (startedRun: boolean) => {
			if (!this._isCompactionInputOperationActive(operation)) return;
			entry.dispatchStarted = true;
			entry.dispatched = true;
			entry.startedRun ||= startedRun;
			if (startedRun && entry.compactionGeneration === this._autoCompactionGeneration) {
				this._compactionInputHandoffStartedRun = true;
			}
			entry.state = "dispatched";
			// The next operation only needs to know that preparation/hand-off is
			// complete, not that the resulting agent run has finished.
			preparation.resolve();
			entry.resolveDispatch();
		};
		const run = (async () => {
			if (waitForPrevious) {
				await previousPreparation;
				// A stale drain waiter must not activate and invalidate the current
				// drain's waiter after the shared previous preparation resumes.
				if (drainGeneration !== undefined && drainGeneration !== this._compactionInputDrainGeneration) return;
				// The older operation may have dispatched or settled while we waited.
				if (entry.state === "cancelled" || entry.state === "settled") return;
				if (entry.dispatched || entry.dispatchStarted) return;
				if (entry.operation !== previousOperationId || !activate()) return;
			}
			if (!this._isCompactionInputOperationActive(operation)) return;
			if (entry.prepared) {
				await this._promptPrepared(
					entry.text,
					entry.images,
					entry.options,
					onDispatch,
					held,
					entry.queueOnly,
					operation,
				);
			} else {
				await this._prompt(entry.text, entry.options, onDispatch, held, operation);
			}
		})();
		const cleanup = () => {
			if (
				this._compactionInputEntries.get(entry.id) === entry &&
				(entry.state === "settled" || entry.state === "cancelled")
			) {
				this._compactionInputEntries.delete(entry.id);
			}
		};
		void run.then(
			() => {
				preparation.resolve();
				if (!this._isCompactionInputOperationActive(operation)) return;
				if (!entry.dispatched) {
					// An extension input handler can consume a prompt without starting a run.
					entry.dispatched = true;
					entry.dispatchStarted = true;
					entry.resolveDispatch();
				}
				entry.state = "settled";
				entry.resolveDone();
				cleanup();
			},
			(error) => {
				preparation.resolve();
				if (!this._isCompactionInputOperationActive(operation)) return;
				if (!entry.dispatched) entry.rejectDispatch(error);
				entry.state = "settled";
				entry.rejectDone(error);
				cleanup();
			},
		);
	}

	/**
	 * Start ordered delivery of input held by an auto-compaction. The result says
	 * whether any held entry started a run, allowing the continuation timer to
	 * wait for dispatch instead of racing it.
	 */
	private _releaseCompactionInputs(): Promise<boolean> {
		if (this._compactionInputDrainPromise) return this._compactionInputDrainPromise;
		if (this._compactionInputQueue.length === 0) return Promise.resolve(false);
		this._compactionInputDraining = true;
		const drainGeneration = ++this._compactionInputDrainGeneration;
		const drain = this._drainCompactionInputs(drainGeneration);
		this._compactionInputDrainPromise = drain;
		// The timer and the compaction handoff both observe this promise. Keep an
		// observer here as well so an unexpected drain failure is never unhandled.
		void drain.catch(() => undefined);
		void drain.then(
			() => {
				if (this._compactionInputDrainPromise === drain) this._compactionInputDrainPromise = undefined;
			},
			() => {
				if (this._compactionInputDrainPromise === drain) this._compactionInputDrainPromise = undefined;
			},
		);
		return drain;
	}

	/** Inputs whose handoff to the agent or a queue has not completed yet. */
	private _pendingCompactionInputDispatches(): HeldCompactionInput[] {
		return [...this._compactionInputEntries.values()].filter(
			(entry) => !entry.dispatched && entry.state !== "settled" && entry.state !== "cancelled",
		);
	}

	/**
	 * Wait for the current compaction handoff, including prompts submitted after
	 * the compaction finally block but before the continuation timer fires.
	 * The result says whether any input started a run.
	 */
	private async _waitForCompactionInputHandoff(): Promise<boolean> {
		const handoffGeneration = this._autoCompactionGeneration;
		let startedRun = this._compactionInputHandoffStartedRun;
		for (;;) {
			const drain = this._compactionInputDrainPromise;
			if (drain) {
				const drainStartedRun = await drain;
				if (handoffGeneration !== this._autoCompactionGeneration) return false;
				startedRun ||= drainStartedRun;
				if (drainStartedRun) this._compactionInputHandoffStartedRun = true;
			}

			const pending = this._pendingCompactionInputDispatches();
			if (pending.length === 0) {
				// Give listeners and newly submitted prompts one checkpoint to join
				// the handoff before allowing a separate continuation.
				await Promise.resolve();
				if (handoffGeneration !== this._autoCompactionGeneration) return false;
				if (!this._compactionInputDrainPromise && this._pendingCompactionInputDispatches().length === 0) {
					return startedRun;
				}
				continue;
			}

			const results = await Promise.allSettled(
				pending.map((entry) => entry.dispatch.then(() => ({ entry, startedRun: entry.startedRun }))),
			);
			if (handoffGeneration !== this._autoCompactionGeneration) return false;
			for (const result of results) {
				if (
					result.status === "fulfilled" &&
					result.value.startedRun &&
					result.value.entry.compactionGeneration === this._autoCompactionGeneration
				) {
					startedRun = true;
					this._compactionInputHandoffStartedRun = true;
				}
			}
		}
	}

	/**
	 * Dispatch held inputs in arrival order, but do not wait for each run to finish
	 * before handing the next input to the active stream. This preserves explicit
	 * steering/follow-up choices and avoids creating competing runs.
	 */
	private async _drainCompactionInputs(drainGeneration: number): Promise<boolean> {
		let startedRun = false;
		try {
			for (;;) {
				while (this._compactionInputQueue.length > 0) {
					if (drainGeneration !== this._compactionInputDrainGeneration) return startedRun;
					// Keep an entry visible until its dispatch settles so pending/clear APIs
					// can still see and cancel input that is preparing asynchronously.
					const entry = this._compactionInputQueue[0];
					if (entry.state === "settled" || entry.state === "cancelled") {
						this._compactionInputQueue.shift();
						continue;
					}
					// If a later raw prompt needs a turn, an earlier idle queue-only
					// entry must own that turn instead of being appended after the
					// later prompt by the agent loop. With no later raw prompt, an
					// explicit steer/follow-up remains queue-only as before.
					const hasLaterRawPrompt = this._compactionInputQueue
						.slice(1)
						.some((queued) => !queued.queueOnly && queued.state !== "settled" && queued.state !== "cancelled");
					if (entry.queueOnly && !startedRun && !this.isStreaming && hasLaterRawPrompt) {
						entry.queueOnly = false;
					}
					const needsDefaultBehavior = startedRun || this.isStreaming;
					entry.options =
						needsDefaultBehavior && !entry.options?.streamingBehavior
							? { ...entry.options, streamingBehavior: "steer" as const }
							: entry.options;
					this._startCompactionInputOperation(entry, true, drainGeneration);
					try {
						await entry.dispatch;
					} catch {
						// The run rejection is delivered to the input caller above;
						// continue releasing later inputs rather than stranding them.
					}
					if (drainGeneration !== this._compactionInputDrainGeneration) return startedRun;
					if (this._compactionInputQueue[0] === entry) this._compactionInputQueue.shift();
					startedRun ||= entry.startedRun;
				}
				// Include input submitted by a listener in the same handoff checkpoint.
				await Promise.resolve();
				if (drainGeneration !== this._compactionInputDrainGeneration) return startedRun;
				if (this._compactionInputQueue.length === 0) return startedRun;
			}
		} finally {
			if (drainGeneration === this._compactionInputDrainGeneration) this._compactionInputDraining = false;
		}
	}

	/** Return held input to callers when compaction cannot install a new context. */
	private _rejectCompactionInputs(reason: unknown, includePreparing = false, lifecycle = false): void {
		// Keep the hold in place until the compaction run's finally block. End-event
		// listeners can still submit input; it must not start against the old context.
		const entries = new Set(this._compactionInputQueue.splice(0));
		for (const entry of this._compactionInputEntries.values()) {
			if (entry.state === "settled" || entry.state === "cancelled") continue;
			// Lifecycle cancellation also settles an idle-origin reservation that has
			// not reached the queue yet. Ordinary compaction failure only touches held
			// or superseded entries, leaving an already-running prompt alone.
			if (includePreparing || (entry.superseded && !entry.dispatchStarted && !entry.dispatched)) entries.add(entry);
		}
		for (const entry of entries) {
			if (lifecycle && (entry.dispatchStarted || entry.dispatched)) {
				// Already-dispatched work keeps its normal operation/agent-run settlement
				// path. Cancelling compaction must not resolve its caller before that run ends.
				continue;
			}
			entry.resolvePreparation();
			entry.superseded = true;
			entry.state = "cancelled";
			if (!entry.dispatched) entry.rejectDispatch(reason);
			entry.rejectDone(reason);
			if (this._compactionInputEntries.get(entry.id) === entry) this._compactionInputEntries.delete(entry.id);
		}
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via dreb.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	async prompt(text: string, options?: PromptOptions): Promise<void> {
		if (this._configuringAutomation) throw new Error("Automation configuration is in progress");
		const immediateCommand = this._isImmediateExtensionCommand(text, options);
		// Reserve every non-command prompt synchronously, including prompts submitted
		// while streaming. If compaction starts while an input hook is pending, the
		// original arrival position is therefore preserved. Prompts already handed to
		// an active stream keep their existing steer/follow-up behavior.
		this._promptsInFlight++;
		try {
			if (immediateCommand) {
				await this._prompt(text, options);
				return;
			}

			const entry = this._createCompactionInput(text, options?.images, options, false, false);
			if (this._compactionInputDraining || this._compactionInputHoldActive) {
				this._enqueueCompactionInput(entry);
			} else {
				this._startCompactionInputOperation(entry);
			}
			await entry.done;
		} finally {
			this._promptsInFlight--;
		}
	}

	private async _prompt(
		text: string,
		options?: PromptOptions,
		onDispatch?: (startedRun: boolean) => void,
		skipCompactionHold = false,
		operation?: CompactionInputOperation,
	): Promise<void> {
		if (!this._isCompactionInputOperationActive(operation)) return;
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;

		// Handle extension commands first (execute immediately, even during streaming)
		// Extension commands manage their own LLM interaction via dreb.sendMessage()
		if (expandPromptTemplates && text.startsWith("/")) {
			const handled = await this._tryExecuteExtensionCommand(text);
			if (!this._isCompactionInputOperationActive(operation)) return;
			if (handled) {
				// Extension command executed, no prompt to send
				return;
			}
		}

		// Emit input event for extension interception (before skill/template expansion)
		let currentText = text;
		let currentImages = options?.images;
		if (this._extensionRunner?.hasHandlers("input")) {
			const inputResult = await this._extensionRunner.emitInput(
				currentText,
				currentImages,
				options?.source ?? "interactive",
			);
			if (!this._isCompactionInputOperationActive(operation)) return;
			if (inputResult.action === "handled") {
				return;
			}
			if (inputResult.action === "transform") {
				currentText = inputResult.text;
				currentImages = inputResult.images ?? currentImages;
			}
		}

		// Expand skill commands (/skill:name args) and prompt templates (/template args)
		let expandedText = currentText;
		if (expandPromptTemplates) {
			expandedText = this._expandSkillCommand(expandedText);
			expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);
		}
		if (operation) {
			operation.entry.text = expandedText;
			operation.entry.images = currentImages ? [...currentImages] : undefined;
			operation.entry.options = options ? { ...options } : undefined;
			operation.entry.prepared = true;
		}

		// Reserved input waits for compacted context when the agent is idle. If a
		// stream is still active, preserve the existing steer/follow-up path instead
		// of starting a rival run or rejecting event-end input.
		const holdForCompaction =
			!operation?.entry.allowFailedCompactionEnd &&
			(this._compactionInputDraining || this._compactionInputHoldActive);
		if (!skipCompactionHold && holdForCompaction) {
			if (operation) this._holdExistingCompactionInput(operation.entry, operation);
			else await this._holdCompactionInput(expandedText, currentImages, options);
			return;
		}

		await this._promptPrepared(
			expandedText,
			currentImages,
			options,
			onDispatch,
			skipCompactionHold,
			false,
			operation,
		);
	}

	/** Dispatch a prepared prompt, or queue it when a stream is already active. */
	private async _promptPrepared(
		expandedText: string,
		currentImages: ImageContent[] | undefined,
		options?: PromptOptions,
		onDispatch?: (startedRun: boolean) => void,
		skipCompactionCheck = false,
		queueOnly = false,
		operation?: CompactionInputOperation,
	): Promise<void> {
		if (!this._isCompactionInputOperationActive(operation)) return;
		if (this._holdOperationForCompaction(operation)) return;
		const compactionOrdered =
			this._compactionInputHoldActive ||
			this._compactionInputDraining ||
			this._hasCompactionContinuationHandoff() ||
			this.agent.hasOrderedQueuedMessages();
		const compactionContinuationActive =
			(this._hasCompactionContinuationHandoff() || this.agent.hasOrderedQueuedMessages()) &&
			(this.isStreaming || this.agent.hasQueuedMessages());
		if (this.isStreaming || queueOnly || compactionContinuationActive) {
			const defaultStreamingBehavior =
				!queueOnly &&
				compactionContinuationActive &&
				this._steeringMessages.length === 0 &&
				this._followUpMessages.length > 0
					? "followUp"
					: "steer";
			const streamingBehavior =
				options?.streamingBehavior ??
				(queueOnly || compactionContinuationActive ? defaultStreamingBehavior : undefined);
			if (!streamingBehavior) {
				throw new Error(
					"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
				);
			}
			if (operation && onDispatch) operation.entry.dispatchStarted = true;
			if (streamingBehavior === "followUp") {
				this._queueFollowUp(expandedText, currentImages, compactionOrdered);
			} else {
				this._queueSteer(expandedText, currentImages, compactionOrdered);
			}
			if (!this.isStreaming && (this._compactionInputDraining || this.agent.hasOrderedQueuedMessages())) {
				// Take ownership of the first idle handoff before yielding so later input
				// queues behind this run and clear/abort microtasks cannot split the handoff.
				// Raw prompts need the same consumer as queue-only input; otherwise abort
				// can cancel the only scheduled continuation and strand the queued message.
				this._cancelCompactionContinuationHandoffs();
				this._continueAfterCompactionInput();
			}
			onDispatch?.(false);
			return;
		}

		const dispatch = async (messagesToSend: AgentMessage[], systemPrompt: string): Promise<void> => {
			// Keep the nudge in the system instructions, not in the user's agreement or feedback.
			if (this._automationTurn?.nudge) systemPrompt += `\n\n${guardNudge}`;
			if (!this._isCompactionInputOperationActive(operation)) return;
			if (operation && onDispatch) operation.entry.dispatchStarted = true;
			this.agent.setSystemPrompt(systemPrompt);
			const promptPromise = this.agent.prompt(messagesToSend);
			if (onDispatch || options?.[promptDispatchCallback]) {
				let promptFailed = false;
				void promptPromise.catch(() => {
					promptFailed = true;
				});
				// Let an immediately rejected prompt win the race. Once the agent has had a
				// chance to reject, the exact handoff is safe without waiting for the whole run.
				queueMicrotask(() => {
					if (promptFailed) return;
					options?.[promptDispatchCallback]?.(messagesToSend);
					onDispatch?.(true);
				});
			}
			await promptPromise;
			await this._waitForAutomaticFollowUps();
		};

		// A hold can begin while before_agent_start is pending. Reuse the final
		// dispatch payload instead of consuming nextTurn messages or running hooks twice.
		const preparedMessages = operation?.entry.preparedDispatchMessages;
		if (preparedMessages && operation) {
			if (!this._isCompactionInputOperationActive(operation)) return;
			this._flushPendingBashMessages();
			this._flushPendingCancellationNotices();
			await dispatch(preparedMessages, operation.entry.preparedDispatchSystemPrompt ?? this._baseSystemPrompt);
			return;
		}

		// Flush any pending bash messages and cancellation notices before the new prompt
		this._flushPendingBashMessages();
		this._flushPendingCancellationNotices();

		// Validate model
		if (!this.model) {
			throw new Error(
				"No model selected.\n\n" +
					`Use /login or set an API key environment variable. See ${join(getDocsPath(), "providers.md")}\n\n` +
					"Then use /model to select a model.",
			);
		}

		// Validate API key
		const apiKey = await this._modelRegistry.getApiKey(this.model);
		if (!this._isCompactionInputOperationActive(operation)) return;
		if (this._holdOperationForCompaction(operation)) return;
		if (!apiKey) {
			const isOAuth = this._modelRegistry.isUsingOAuth(this.model);
			if (isOAuth) {
				throw new Error(
					`Authentication failed for "${this.model.provider}". ` +
						`Credentials may have expired or network is unavailable. ` +
						`Run '/login ${this.model.provider}' to re-authenticate.`,
				);
			}
			throw new Error(
				`No API key found for ${this.model.provider}.\n\n` +
					`Use /login or set an API key environment variable. See ${join(getDocsPath(), "providers.md")}`,
			);
		}

		if (!skipCompactionCheck) {
			// Check if we need to compact before sending (catches aborted responses).
			// The prompt below is already the next request, so compaction must not
			// schedule a competing agent.continue().
			const lastAssistant = this._findLastAssistantMessage();
			if (lastAssistant) {
				await this._checkCompaction(lastAssistant, false, true);
			}
		}
		if (!this._isCompactionInputOperationActive(operation)) return;
		if (this._holdOperationForCompaction(operation)) return;

		// Build messages array (custom message if any, then user message)
		const messages: AgentMessage[] = [];

		// Add user message
		const userContent: (TextContent | ImageContent)[] = [{ type: "text", text: expandedText }];
		if (currentImages) {
			userContent.push(...currentImages);
		}
		messages.push({
			role: "user",
			content: userContent,
			timestamp: Date.now(),
		});

		// Inject any pending "nextTurn" messages as context alongside the user message
		for (const msg of this._pendingNextTurnMessages) {
			messages.push(msg);
		}
		this._pendingNextTurnMessages = [];

		// Emit before_agent_start extension event
		let systemPrompt = this._baseSystemPrompt;
		if (this._extensionRunner) {
			let result: BeforeAgentStartResult;
			if (operation?.entry.beforeAgentStartPrepared) {
				result = operation.entry.beforeAgentStartResult;
			} else {
				result = await this._extensionRunner.emitBeforeAgentStart(
					expandedText,
					currentImages,
					this._baseSystemPrompt,
				);
				if (operation) {
					operation.entry.beforeAgentStartPrepared = true;
					operation.entry.beforeAgentStartResult = result;
				}
			}
			// Add all custom messages from extensions
			if (result?.messages) {
				for (const msg of result.messages) {
					messages.push({
						role: "custom",
						customType: msg.customType,
						content: msg.content,
						display: msg.display,
						details: msg.details,
						timestamp: Date.now(),
					});
				}
			}
			systemPrompt = result?.systemPrompt ?? systemPrompt;
		}
		if (!this._isCompactionInputOperationActive(operation)) return;
		if (operation) {
			operation.entry.preparedDispatchMessages = messages;
			operation.entry.preparedDispatchSystemPrompt = systemPrompt;
		} else if (this._compactionInputHoldActive && !this._compactionInputDraining) {
			// Immediate/legacy callers do not have a reservation object. Preserve the
			// already-prepared payload if compaction began while their hook was pending.
			const entry = this._createCompactionInput(expandedText, currentImages, options, true, false);
			entry.preparedDispatchMessages = messages;
			entry.preparedDispatchSystemPrompt = systemPrompt;
			this._enqueueCompactionInput(entry);
			await entry.done;
			return;
		}
		if (this._holdOperationForCompaction(operation)) return;
		await dispatch(messages, systemPrompt);
	}

	/** Whether prompt() can execute this command synchronously without holding it. */
	private _isImmediateExtensionCommand(text: string, options?: PromptOptions): boolean {
		if ((options?.expandPromptTemplates ?? true) === false || !text.startsWith("/") || !this._extensionRunner) {
			return false;
		}
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		return !!this._extensionRunner.getCommand(commandName);
	}

	/**
	 * Try to execute an extension command. Returns true if command was found and executed.
	 */
	private async _tryExecuteExtensionCommand(text: string): Promise<boolean> {
		if (!this._extensionRunner) return false;

		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		const command = this._extensionRunner.getCommand(commandName);
		if (!command) return false;

		// Get command context from extension runner (includes session control methods)
		const ctx = this._extensionRunner.createCommandContext();

		try {
			await command.handler(args, ctx);
			return true;
		} catch (err) {
			// Emit error via extension runner
			this._extensionRunner.emitError({
				extensionPath: `command:${commandName}`,
				event: "command",
				error: err instanceof Error ? err.message : String(err),
			});
			return true;
		}
	}

	/**
	 * Expand skill commands (/skill:name args) to their full content.
	 * Returns the expanded text, or the original text if not a skill command or skill not found.
	 * Applies content substitution: $ARGUMENTS, $0, $1..., ${DREB_SKILL_DIR}, ${DREB_SESSION_ID}.
	 * Emits errors via extension runner if file read fails.
	 */
	private _expandSkillCommand(text: string): string {
		if (!text.startsWith("/skill:")) return text;

		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

		const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
		if (!skill) {
			log.warn(`Unknown skill "${skillName}" — no skill found with that name`);
			return text;
		}

		try {
			return expandSkillContent(skill, args, this.sessionId);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			this.warnInSession(`Skill expansion failed for "${skillName}": ${message}`);
			if (this._extensionRunner) {
				this._extensionRunner.emitError({
					extensionPath: skill.filePath,
					event: "skill_expansion",
					error: message,
				});
			}
			return text; // Return original on error
		}
	}

	/**
	 * Queue a steering message while the agent is running.
	 * Delivered after the current assistant turn finishes executing its tool calls,
	 * before the next LLM call.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @throws Error if text is an extension command
	 */
	async steer(text: string, images?: ImageContent[]): Promise<void> {
		// Check for extension commands (cannot be queued)
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		// Expand skill commands and prompt templates
		let expandedText = this._expandSkillCommand(text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);

		const useReservation = !this.isStreaming || this._compactionInputDraining || this._compactionInputHoldActive;
		if (useReservation) {
			const entry = this._createCompactionInput(
				expandedText,
				images,
				{ expandPromptTemplates: false, streamingBehavior: "steer" },
				true,
				true,
			);
			if (!this._autoCompactionEndAllowInput && (this._compactionInputDraining || this._compactionInputHoldActive)) {
				this._enqueueCompactionInput(entry);
			} else {
				this._startCompactionInputOperation(entry);
			}
			await entry.dispatch;
			return;
		}
		this._queueSteer(
			expandedText,
			images,
			this.agent.hasOrderedQueuedMessages() || this._hasCompactionContinuationHandoff(),
		);
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @throws Error if text is an extension command
	 */
	async followUp(text: string, images?: ImageContent[]): Promise<void> {
		// Check for extension commands (cannot be queued)
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		// Expand skill commands and prompt templates
		let expandedText = this._expandSkillCommand(text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);

		const useReservation = !this.isStreaming || this._compactionInputDraining || this._compactionInputHoldActive;
		if (useReservation) {
			const entry = this._createCompactionInput(
				expandedText,
				images,
				{ expandPromptTemplates: false, streamingBehavior: "followUp" },
				true,
				true,
			);
			if (!this._autoCompactionEndAllowInput && (this._compactionInputDraining || this._compactionInputHoldActive)) {
				this._enqueueCompactionInput(entry);
			} else {
				this._startCompactionInputOperation(entry);
			}
			await entry.dispatch;
			return;
		}
		this._queueFollowUp(
			expandedText,
			images,
			this.agent.hasOrderedQueuedMessages() || this._hasCompactionContinuationHandoff(),
		);
	}

	/**
	 * Internal: Queue a steering message (already expanded, no extension command check).
	 */
	private _queueSteer(text: string, images?: ImageContent[], ordered = false): void {
		this._steeringMessages.push({ text, images: images ? [...images] : undefined });
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		this.agent.steer(
			{
				role: "user",
				content,
				timestamp: Date.now(),
			},
			{ ordered },
		);
	}

	/**
	 * Internal: Queue a follow-up message (already expanded, no extension command check).
	 */
	private _queueFollowUp(text: string, images?: ImageContent[], ordered = false): void {
		this._followUpMessages.push({ text, images: images ? [...images] : undefined });
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		this.agent.followUp(
			{
				role: "user",
				content,
				timestamp: Date.now(),
			},
			{ ordered },
		);
	}

	/**
	 * Throw an error if the text is an extension command.
	 */
	private _throwIfExtensionCommand(text: string): void {
		if (!this._extensionRunner) return;

		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const command = this._extensionRunner.getCommand(commandName);

		if (command) {
			throw new Error(
				`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles three cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		const appMessage = {
			role: "custom" as const,
			customType: message.customType,
			content: message.content,
			display: message.display,
			details: message.details,
			timestamp: Date.now(),
		} satisfies CustomMessage<T>;
		if (options?.deliverAs === "nextTurn") {
			this._pendingNextTurnMessages.push(appMessage);
		} else if (this.isStreaming) {
			if (options?.deliverAs === "followUp") {
				this.agent.followUp(appMessage);
			} else {
				this.agent.steer(appMessage);
			}
		} else if (options?.triggerTurn) {
			await this.agent.prompt(appMessage);
		} else {
			this.agent.appendMessage(appMessage);
			this.sessionManager.appendCustomMessageEntry(
				message.customType,
				message.content,
				message.display,
				message.details,
			);
			this._emit({ type: "message_start", message: appMessage });
			this._emit({ type: "message_end", message: appMessage });
		}
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp" },
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		// Use prompt() with expandPromptTemplates: false to skip command handling and template expansion
		await this.prompt(text, {
			expandPromptTemplates: false,
			streamingBehavior: options?.deliverAs,
			images,
			source: "extension",
		});
	}

	/** Held entries that have not been handed to the agent can still be inspected or cleared. */
	private _cancellableCompactionInputs(): HeldCompactionInput[] {
		const entries = new Map<number, HeldCompactionInput>();
		for (const entry of this._compactionInputQueue) entries.set(entry.id, entry);
		for (const entry of this._compactionInputEntries.values()) {
			if (entry.superseded && !entry.dispatchStarted && !entry.dispatched) entries.set(entry.id, entry);
		}
		return [...entries.values()]
			.filter(
				(entry) =>
					!entry.dispatchStarted && !entry.dispatched && entry.state !== "cancelled" && entry.state !== "settled",
			)
			.sort((a, b) => a.id - b.id);
	}

	private _compactionInputPayload(entry: HeldCompactionInput): { text: string; images?: ImageContent[] } {
		return { text: entry.text, images: entry.images ? [...entry.images] : undefined };
	}

	/**
	 * Clear all queued messages and return them.
	 * Useful for restoring to editor when user aborts.
	 * @returns Object with steering and followUp arrays
	 */
	clearQueue(): {
		steering: string[];
		followUp: string[];
		steeringMessages: Array<{ text: string; images?: ImageContent[] }>;
		followUpMessages: Array<{ text: string; images?: ImageContent[] }>;
	} {
		const held = this._cancellableCompactionInputs();
		if (held.length > 0) {
			const heldIds = new Set(held.map((entry) => entry.id));
			this._compactionInputQueue = this._compactionInputQueue.filter((entry) => !heldIds.has(entry.id));
			for (const entry of held) {
				entry.resolvePreparation();
				entry.superseded = true;
				entry.state = "cancelled";
				entry.rejectDispatch(new Error("Queued message cleared"));
				entry.rejectDone(new Error("Queued message cleared"));
				if (this._compactionInputEntries.get(entry.id) === entry) this._compactionInputEntries.delete(entry.id);
			}
		}
		const heldSteering = held
			.filter((entry) => entry.options?.streamingBehavior !== "followUp")
			.map((entry) => this._compactionInputPayload(entry));
		const heldFollowUp = held
			.filter((entry) => entry.options?.streamingBehavior === "followUp")
			.map((entry) => this._compactionInputPayload(entry));
		const steeringMessages = [
			...this._steeringMessages.map((message) => ({
				text: message.text,
				images: message.images ? [...message.images] : undefined,
			})),
			...heldSteering,
		];
		const followUpMessages = [
			...this._followUpMessages.map((message) => ({
				text: message.text,
				images: message.images ? [...message.images] : undefined,
			})),
			...heldFollowUp,
		];
		const steering = steeringMessages.map((message) => message.text);
		const followUp = followUpMessages.map((message) => message.text);
		const clearedMessages =
			held.length > 0 ||
			this._steeringMessages.length > 0 ||
			this._followUpMessages.length > 0 ||
			this.agent.hasQueuedMessages();
		this._steeringMessages = [];
		this._followUpMessages = [];
		this.agent.clearAllQueues();
		if (clearedMessages) {
			// A non-empty clear also invalidates continuation work that has not been
			// scheduled yet, including a synchronous auto_compaction_end listener.
			this._compactionInputClearGeneration++;
			const hadPendingContinuation =
				this._automaticContinuationTimers.size > 0 || this._hasPendingAutomaticContinuation();
			this._cancelAutomaticContinuations();
			if (hadPendingContinuation) this._resolveRecoveryAfterAgentEvents();
		}
		return { steering, followUp, steeringMessages, followUpMessages };
	}

	/** Number of pending messages (includes both steering and follow-up) */
	get pendingMessageCount(): number {
		return this._steeringMessages.length + this._followUpMessages.length + this._cancellableCompactionInputs().length;
	}

	/** Get pending steering message text (read-only compatibility view). */
	getSteeringMessages(): readonly string[] {
		const held = this._cancellableCompactionInputs()
			.filter((entry) => entry.options?.streamingBehavior !== "followUp")
			.map((entry) => entry.text);
		return [...this._steeringMessages.map((message) => message.text), ...held];
	}

	/** Get pending follow-up message text (read-only compatibility view). */
	getFollowUpMessages(): readonly string[] {
		const held = this._cancellableCompactionInputs()
			.filter((entry) => entry.options?.streamingBehavior === "followUp")
			.map((entry) => entry.text);
		return [...this._followUpMessages.map((message) => message.text), ...held];
	}

	/** Get full pending steering payloads, including inline image attachments. */
	getSteeringMessagePayloads(): readonly { text: string; images?: ImageContent[] }[] {
		const held = this._cancellableCompactionInputs()
			.filter((entry) => entry.options?.streamingBehavior !== "followUp")
			.map((entry) => this._compactionInputPayload(entry));
		return [...this._steeringMessages, ...held];
	}

	/** Get full pending follow-up payloads, including inline image attachments. */
	getFollowUpMessagePayloads(): readonly { text: string; images?: ImageContent[] }[] {
		const held = this._cancellableCompactionInputs()
			.filter((entry) => entry.options?.streamingBehavior === "followUp")
			.map((entry) => this._compactionInputPayload(entry));
		return [...this._followUpMessages, ...held];
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 */
	async abort(): Promise<void> {
		this.invalidateAutomationDraft();
		this._automationTurn?.abort.abort();
		try {
			if (
				this._autoCompactionAbortController ||
				this._compactionInputHoldActive ||
				this._compactionInputDraining ||
				this._compactionInputDrainPromise ||
				this._compactionInputQueue.length > 0 ||
				this._automaticContinuationTimers.size > 0 ||
				this._hasPendingAutomaticContinuation()
			) {
				this._cancelAutoCompactionForLifecycle("Session aborted");
			}
		} finally {
			this.abortRetry();
			// Like abortRetry(), release prompt() callers waiting for automatic context recovery.
			this._resolveRecovery();
			this.agent.abort();
			await this.agent.waitForIdle();
			this._clearCompactionOrderingWhenIdle();
		}
	}

	/**
	 * Start a new session, optionally with initial messages and parent tracking.
	 * Clears all messages and starts a new session.
	 * Listeners are preserved and will continue receiving events.
	 * @param options.parentSession - Optional parent session path for tracking
	 * @param options.setup - Optional callback to initialize session (e.g., append messages)
	 * @returns true if completed, false if cancelled by extension
	 */
	async newSession(options?: {
		parentSession?: string;
		setup?: (sessionManager: SessionManager) => Promise<void>;
	}): Promise<boolean> {
		const previousSessionFile = this.sessionFile;

		// Emit session_before_switch event with reason "new" (can be cancelled)
		if (this._extensionRunner?.hasHandlers("session_before_switch")) {
			const result = (await this._extensionRunner.emit({
				type: "session_before_switch",
				reason: "new",
			})) as SessionBeforeSwitchResult | undefined;

			if (result?.cancel) {
				return false;
			}
		}

		this._disconnectFromAgent();
		await this.abort();
		await this._persistPendingCancellationNoticesBeforeSessionChange();
		this.agent.reset();
		this._dispatchArbiter.clearContext();
		this.sessionManager.newSession({ parentSession: options?.parentSession, cwd: this.cwd });
		this.agent.sessionId = this.sessionManager.getSessionId();
		this._steeringMessages = [];
		this._followUpMessages = [];
		this._pendingNextTurnMessages = [];

		this.sessionManager.appendThinkingLevelChange(this.thinkingLevel);

		// Run setup callback if provided (e.g., to append initial messages)
		if (options?.setup) {
			await options.setup(this.sessionManager);
			// Sync agent state with session manager after setup
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.replaceMessages(sessionContext.messages);
		}

		this._reconnectToAgent();

		// Emit session_switch event with reason "new" to extensions
		if (this._extensionRunner) {
			await this._extensionRunner.emit({
				type: "session_switch",
				reason: "new",
				previousSessionFile,
			});
		}

		// Emit session event to custom tools
		return true;
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private async _emitModelSelect(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle" | "restore",
	): Promise<void> {
		if (!this._extensionRunner) return;
		if (modelsAreEqual(previousModel, nextModel)) return;
		await this._extensionRunner.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	/**
	 * Set model directly.
	 * Validates API key, saves to session and settings.
	 * @throws Error if no API key available for the model
	 */
	async setModel(model: Model<any>): Promise<void> {
		const apiKey = await this._modelRegistry.getApiKey(model);
		if (!apiKey) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}
		this._validateModelPromptSettings(model);

		const previousModel = this.model;
		const thinkingLevel = this._getThinkingLevelForModelSwitch();
		this.agent.setModel(this._applyContextTier(model));
		this._refreshThinkingDisplay(model);
		this.sessionManager.appendModelChange(model.provider, model.id);
		this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
		this._baseSystemPrompt = this._rebuildSystemPrompt(this.getActiveToolNames());
		this.agent.setSystemPrompt(this._baseSystemPrompt);

		// Re-clamp thinking level for new model's capabilities
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(model, previousModel, "set");
	}

	/**
	 * Refresh the live agent's thinkingDisplay for a (possibly) new model. The default
	 * depends on the model (adaptive-thinking models default to "summarized"), so this
	 * must run on every model switch. Keyed by model id from shared settings, so it
	 * resolves identically to how createAgentSession seeds it at startup.
	 */
	private _refreshThinkingDisplay(model: Model<any>): void {
		this.agent.thinkingDisplay = resolveThinkingDisplay(
			model,
			this.settingsManager.getModelThinkingDisplay(model.id),
		);
	}

	/** Reject malformed or conflicting target-model prompt settings before mutating session state. */
	private _validateModelPromptSettings(model: Model<any>): void {
		this._resolveModelPromptSettings(model);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(direction: "forward" | "backward" = "forward"): Promise<ModelCycleResult | undefined> {
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction);
		}
		return this._cycleAvailableModel(direction);
	}

	private async _getScopedModelsWithApiKey(): Promise<Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>> {
		const apiKeysByProvider = new Map<string, string | undefined>();
		const result: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> = [];

		for (const scoped of this._scopedModels) {
			const provider = scoped.model.provider;
			let apiKey: string | undefined;
			if (apiKeysByProvider.has(provider)) {
				apiKey = apiKeysByProvider.get(provider);
			} else {
				apiKey = await this._modelRegistry.getApiKeyForProvider(provider);
				apiKeysByProvider.set(provider, apiKey);
			}

			if (apiKey) {
				result.push(scoped);
			}
		}

		return result;
	}

	private async _cycleScopedModel(direction: "forward" | "backward"): Promise<ModelCycleResult | undefined> {
		const scopedModels = await this._getScopedModelsWithApiKey();
		if (scopedModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = scopedModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const next = scopedModels[nextIndex];
		this._validateModelPromptSettings(next.model);
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.thinkingLevel);

		// Apply model
		this.agent.setModel(this._applyContextTier(next.model));
		this._refreshThinkingDisplay(next.model);
		this.sessionManager.appendModelChange(next.model.provider, next.model.id);
		this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);
		this._baseSystemPrompt = this._rebuildSystemPrompt(this.getActiveToolNames());
		this.agent.setSystemPrompt(this._baseSystemPrompt);

		// Apply thinking level.
		// - Explicit scoped model thinking level overrides current session level
		// - Undefined scoped model thinking level inherits the current session preference
		// setThinkingLevel clamps to model capabilities.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(next.model, currentModel, "cycle");

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(direction: "forward" | "backward"): Promise<ModelCycleResult | undefined> {
		const availableModels = await this._modelRegistry.getAvailable();
		if (availableModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = availableModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const nextModel = availableModels[nextIndex];

		const apiKey = await this._modelRegistry.getApiKey(nextModel);
		if (!apiKey) {
			throw new Error(`No API key for ${nextModel.provider}/${nextModel.id}`);
		}
		this._validateModelPromptSettings(nextModel);

		const thinkingLevel = this._getThinkingLevelForModelSwitch();
		this.agent.setModel(this._applyContextTier(nextModel));
		this._refreshThinkingDisplay(nextModel);
		this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);
		this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);
		this._baseSystemPrompt = this._rebuildSystemPrompt(this.getActiveToolNames());
		this.agent.setSystemPrompt(this._baseSystemPrompt);

		// Re-clamp thinking level for new model's capabilities
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(nextModel, currentModel, "cycle");

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves to session and settings only if the level actually changes.
	 */
	setThinkingLevel(level: ThinkingLevel): void {
		const effectiveLevel = clampThinkingLevel(this.model, level);

		// Only persist if actually changing
		const isChanging = effectiveLevel !== this.agent.state.thinkingLevel;

		this.agent.setThinkingLevel(effectiveLevel);

		if (isChanging) {
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			// A capability clamp (non-reasoning model, `off` on an always-thinking model,
			// unsupported xhigh/max) must not overwrite the saved preference, so the next
			// capable model can honor it again.
			if (this.supportsThinking() && effectiveLevel === level) {
				this.settingsManager.setDefaultThinkingLevel(effectiveLevel);
			}
		}
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model, in ascending order.
	 * `off` is omitted for models whose thinking cannot be turned off (Claude Opus 5.5+),
	 * and `xhigh` / `max` are included independently per model capability.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		return getAvailableThinkingLevels(this.model);
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		const savedLevel = this.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
		if (!this.supportsThinking()) {
			return savedLevel;
		}
		// When the current level is only the capability clamp of the saved preference
		// (e.g. saved `off` shown as `minimal` on Opus 5.5), carry the saved preference
		// to the next model instead of the clamped value.
		if (clampThinkingLevel(this.model, savedLevel) === this.thinkingLevel) {
			return savedLevel;
		}
		return this.thinkingLevel;
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.agent.setSteeringMode(mode);
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.agent.setFollowUpMode(mode);
		this.settingsManager.setFollowUpMode(mode);
	}

	// =========================================================================
	// Compaction
	// =========================================================================

	/**
	 * Manually compact the session context.
	 * Aborts current agent operation first.
	 * @param customInstructions Optional instructions for the compaction summary
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		this._disconnectFromAgent();
		await this.abort();
		this._compactionAbortController = new AbortController();

		try {
			if (!this.model) {
				throw new Error("No model selected");
			}

			const apiKey = await this._modelRegistry.getApiKey(this.model);
			if (!apiKey) {
				throw new Error(`No API key for ${this.model.provider}`);
			}

			const pathEntries = this.sessionManager.getBranch();
			const settings = this.settingsManager.getCompactionSettings();

			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) {
				// Check why we can't compact
				const lastEntry = pathEntries[pathEntries.length - 1];
				if (lastEntry?.type === "compaction") {
					throw new Error("Already compacted");
				}
				throw new Error("Nothing to compact (session too small)");
			}

			let extensionCompaction: CompactionResult | undefined;
			let fromExtension = false;

			if (this._extensionRunner?.hasHandlers("session_before_compact")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions,
					signal: this._compactionAbortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (result?.cancel) {
					throw new Error("Compaction cancelled");
				}

				if (result?.compaction) {
					extensionCompaction = result.compaction;
					fromExtension = true;
				}
			}

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				details = extensionCompaction.details;
			} else {
				// Generate compaction result
				const result = await compact(
					preparation,
					this.model,
					apiKey,
					customInstructions,
					this._compactionAbortController.signal,
					this.sessionId,
				);
				summary = result.summary;
				firstKeptEntryId = result.firstKeptEntryId;
				tokensBefore = result.tokensBefore;
				details = result.details;
			}

			if (this._compactionAbortController.signal.aborted) {
				throw new Error("Compaction cancelled");
			}

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension);
			const newEntries = this.sessionManager.getEntries();
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.replaceMessages(sessionContext.messages);
			// Re-derive the K3 context tier: the compacted context is small again,
			// so the session returns to the cheaper 256k wire tier.
			if (this.model) {
				this.agent.setModel(this._applyContextTier(this.model));
			}

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
				});
			}

			return {
				summary,
				firstKeptEntryId,
				tokensBefore,
				details,
			};
		} finally {
			this._compactionAbortController = undefined;
			this._reconnectToAgent();
			// Cancellation notices that arrived while compacting were held back; deliver them
			// now that the compacted context is in place.
			this._flushPendingCancellationNotices();
		}
	}

	private _hasCompactionContinuationHandoff(): boolean {
		for (const handoff of this._automaticContinuationHandoffs) {
			if (handoff.compaction) return true;
		}
		return false;
	}

	private _hasPendingAutomaticContinuation(): boolean {
		for (const handoff of this._automaticContinuationHandoffs) {
			if (!handoff.started && !handoff.cancelled) return true;
		}
		return false;
	}

	/** Cancel only the delayed compaction handoff superseded by an immediate input drain. */
	private _cancelCompactionContinuationHandoffs(): void {
		for (const handoff of [...this._automaticContinuationHandoffs]) {
			if (!handoff.compaction || handoff.started) continue;
			handoff.cancelled = true;
			if (handoff.timer) {
				clearTimeout(handoff.timer);
				this._automaticContinuationTimers.delete(handoff.timer);
			}
			this._automaticContinuationHandoffs.delete(handoff);
		}
	}

	private _cancelAutomaticContinuations(): void {
		for (const timer of this._automaticContinuationTimers) clearTimeout(timer);
		this._automaticContinuationTimers.clear();
		for (const handoff of [...this._automaticContinuationHandoffs]) {
			if (!handoff.started) {
				// A fired timer may already be awaiting its input handoff. Mark it
				// cancelled so its eventual callback cannot start a stale continuation.
				handoff.cancelled = true;
				this._automaticContinuationHandoffs.delete(handoff);
			}
		}
	}

	private _isAutoCompactionCurrent(controller: AbortController, generation: number): boolean {
		return (
			this._autoCompactionAbortController === controller &&
			this._autoCompactionGeneration === generation &&
			!controller.signal.aborted
		);
	}

	/** Invalidate an old compaction before aborting or changing sessions. */
	private _cancelAutoCompactionForLifecycle(reason: string): void {
		if (this._compactionLifecycleCancellationInProgress) return;
		this._compactionLifecycleCancellationInProgress = true;
		try {
			if (this._autoCompactionEndGeneration !== this._autoCompactionGeneration) {
				// Emit before invalidating so listeners can perform their normal cleanup.
				// Held inputs are settled below with the caller's cancellation reason.
				this._emitAutoCompactionEnd(
					{
						type: "auto_compaction_end",
						result: undefined,
						aborted: true,
						willRetry: false,
					},
					false,
					false,
				);
			}
		} finally {
			try {
				this._autoCompactionGeneration++;
				const controller = this._autoCompactionAbortController;
				this._autoCompactionAbortController = undefined;
				controller?.abort();
				this._compactionInputHoldActive = false;
				this._compactionInputDrainGeneration++;
				this._compactionInputDraining = false;
				this._compactionInputDrainPromise = undefined;
				this._rejectCompactionInputs(new Error(reason), true, true);
				this._cancelAutomaticContinuations();
				this._clearCompactionOrderingWhenIdle();
				// With no active run or queued event there is no later agent_end to settle
				// recovery. Otherwise the active run/event boundary owns settlement, even
				// when its continuation timer is cancelled.
				this._resolveRecoveryAfterAgentEvents();
			} finally {
				this._compactionLifecycleCancellationInProgress = false;
			}
		}
	}

	/**
	 * Cancel in-progress compaction (manual or auto).
	 */
	abortCompaction(): void {
		this._compactionAbortController?.abort();
		if (
			this._autoCompactionAbortController ||
			this._compactionInputHoldActive ||
			this._compactionInputDraining ||
			this._compactionInputDrainPromise ||
			this._compactionInputQueue.length ||
			this._automaticContinuationTimers.size ||
			this._hasPendingAutomaticContinuation()
		) {
			this._cancelAutoCompactionForLifecycle("Auto-compaction cancelled");
		}
		this._clearCompactionOrderingWhenIdle();
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this._branchSummaryAbortController?.abort();
	}

	/**
	 * Check if compaction is needed and run it.
	 * Called after agent_end and before prompt submission.
	 *
	 * Two cases:
	 * 1. Overflow: LLM returned context overflow error, remove error message from agent state, compact, auto-retry
	 * 2. Threshold: Context over threshold, compact, NO auto-retry (user continues manually)
	 *
	 * Checks run on a serialization chain: a check that arrives while another
	 * check's compaction is still in flight (e.g. a prompt submitted during an
	 * agent_end compaction) waits for it, then evaluates instead of starting a
	 * competing compaction. If an earlier queued check compacted or rebuilt
	 * context first, the captured message is pre-compaction and the
	 * pre-compaction staleness guard inside _doCheckCompaction skips it.
	 *
	 * @param assistantMessage The assistant message to check
	 * @param skipAbortedCheck If false, include aborted messages (for pre-prompt check). Default: true
	 * @param requestWillFollow Whether the caller will issue the next request without agent.continue().
	 */
	private _checkCompaction(
		assistantMessage: AssistantMessage,
		skipAbortedCheck = true,
		requestWillFollow = false,
	): Promise<void> {
		const work = async (): Promise<void> => {
			// A run started outside this chain (the mid-turn hook) may still
			// be in flight; wait for it before evaluating.
			if (this._autoCompactionInFlight) {
				await this._autoCompactionInFlight.catch(() => undefined);
			}
			await this._doCheckCompaction(assistantMessage, skipAbortedCheck, requestWillFollow);
		};
		const run = this._autoCompactionChain.then(work);
		this._autoCompactionChain = run.catch(() => undefined);
		return run;
	}

	/**
	 * Evaluate compaction needs and run a tracked compaction if warranted.
	 * Runs inside the _checkCompaction serialization chain.
	 *
	 * Two cases:
	 * 1. Overflow: LLM returned context overflow error, remove error message from agent state, compact, auto-retry
	 * 2. Threshold: Context over threshold, compact, NO auto-retry (user continues manually)
	 *
	 * @param assistantMessage The assistant message to check
	 * @param skipAbortedCheck If false, include aborted messages (for pre-prompt check). Default: true
	 * @param requestWillFollow Whether the caller will issue the next request without agent.continue().
	 */
	private async _doCheckCompaction(
		assistantMessage: AssistantMessage,
		skipAbortedCheck = true,
		requestWillFollow = false,
	): Promise<void> {
		const settings = { ...this.settingsManager.getCompactionSettings(), enabled: this.autoCompactionEnabled };

		// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return;

		// A safety refusal is declined again on the same context, and compacting after it ends
		// in an automatic continuation that re-sends the refused turn. Only compact once the
		// user issues the next request (the pre-prompt check), which never auto-continues.
		if (assistantMessage.refusal && !requestWillFollow) return;

		let contextWindow = this.model?.contextWindow ?? 0;

		// Skip overflow check if the message came from a different model.
		// This handles the case where user switched from a smaller-context model (e.g. opus)
		// to a larger-context model (e.g. codex) - the overflow error from the old model
		// shouldn't trigger compaction for the new model.
		const sameModel =
			this.model && assistantMessage.provider === this.model.provider && assistantMessage.model === this.model.id;

		// Skip compaction checks if this assistant message is older than the latest
		// compaction boundary. This prevents a stale pre-compaction usage/error
		// from retriggering compaction on the first prompt after compaction.
		const compactionEntry = getLatestCompactionEntry(this.sessionManager.getBranch());
		const assistantIsFromBeforeCompaction =
			compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime();
		if (assistantIsFromBeforeCompaction) {
			return;
		}

		// Case 1: Overflow - LLM returned a context error, or exhausted its
		// configured output limit when that output could not fit beside the request.
		const estimatedInputTokens = estimateContextTokens(this.agent.state.messages.slice(0, -1)).tokens;
		if (
			sameModel &&
			isContextOverflow(assistantMessage, contextWindow, {
				maxOutputTokens: this.model?.maxTokens,
				estimatedInputTokens,
			})
		) {
			// K3 auto context tier: an overflow in the 256k tier upgrades to the
			// 1M tier instead of compacting — the Kimi backend grows the prompt
			// cache seamlessly. This runs even when compaction is disabled since
			// no context reduction is involved.
			if (this._tryUpgradeK3ContextTier()) {
				// Remove the error message from agent state (it IS saved to session
				// for history, but we don't want it in context for the retry)
				this._removeLastAssistantMessage();
				if (!requestWillFollow) {
					this._scheduleAutomaticContinuation("Agent failed to continue after context window upgrade");
				}
				return;
			}

			if (!settings.enabled) return;

			if (this._overflowRecoveryAttempted) {
				this._emit({
					type: "auto_compaction_end",
					result: undefined,
					aborted: false,
					willRetry: requestWillFollow,
					errorMessage:
						"Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
				});
				return;
			}

			this._overflowRecoveryAttempted = true;
			// Remove the error message from agent state (it IS saved to session for history,
			// but we don't want it in context for the retry)
			this._removeLastAssistantMessage();
			await this._trackAutoCompaction("overflow", true, requestWillFollow);
			return;
		}

		// A genuine output-limit exhaustion cannot be fixed by discarding conversation
		// history. Only the context-constrained case above enters compact-and-retry.
		if (isOutputLimitExhaustion(assistantMessage)) return;

		// Case 2: Threshold - context is getting large
		// For error messages (no usage data), estimate from last successful response.
		// This ensures sessions that hit persistent API errors (e.g. 529) can still compact.
		let contextTokens: number;
		if (assistantMessage.stopReason === "error") {
			const messages = this.agent.state.messages;
			const estimate = estimateContextTokens(messages);
			if (estimate.lastUsageIndex === null) return; // No usage data at all
			// Verify the usage source is post-compaction. Kept pre-compaction messages
			// have stale usage reflecting the old (larger) context and would falsely
			// trigger compaction right after one just finished.
			const usageMsg = messages[estimate.lastUsageIndex];
			if (
				compactionEntry &&
				usageMsg.role === "assistant" &&
				(usageMsg as AssistantMessage).timestamp <= new Date(compactionEntry.timestamp).getTime()
			) {
				return;
			}
			contextTokens = estimate.tokens;
		} else {
			contextTokens = calculateContextTokens(assistantMessage.usage);
		}

		// K3 auto context tier: reaching the 256k cutoff upgrades to the 1M tier
		// instead of compacting. This is model-capability management, not context
		// reduction, so it applies even when compaction is disabled. The cutoff is
		// fixed at the default compaction threshold of the 256k window; a
		// user-lowered compaction threshold takes precedence and effectively
		// disables the upgrade.
		if (shouldUpgradeK3Tier(this.model, contextTokens)) {
			// A user-lowered compaction threshold takes precedence over the
			// upgrade: if the user's compact point for the 256k window sits below
			// the default cutoff and is already exceeded, compact instead.
			const userCompactPoint = K3_256K_CONTEXT_WINDOW - settings.reserveTokens;
			const userThresholdPreempts =
				settings.enabled && userCompactPoint < K3_UPGRADE_CUTOFF_TOKENS && contextTokens > userCompactPoint;
			if (!userThresholdPreempts) {
				this._tryUpgradeK3ContextTier();
				contextWindow = this.model?.contextWindow ?? contextWindow;
			}
		}

		if (!settings.enabled) return;

		if (shouldCompact(contextTokens, contextWindow, settings)) {
			await this._trackAutoCompaction("threshold", false, requestWillFollow);
		}
	}

	/**
	 * Apply the K3 auto context tier to a model being set on the agent. The
	 * user-facing `k3` model runs on the cheaper `k3-256k` wire model ID until
	 * the session context grows past the 256k cutoff; no-op for other models.
	 * See k3-context-tier.ts.
	 */
	private _applyContextTier(model: Model<any>): Model<any> {
		return deriveK3ContextTierModel(model, estimateContextTokens(this.agent.state.messages).tokens);
	}

	/** Remove the last message from agent state when it is an assistant message. */
	private _removeLastAssistantMessage(): void {
		const messages = this.agent.state.messages;
		if (messages.length > 0 && messages[messages.length - 1].role === "assistant") {
			this.agent.replaceMessages(messages.slice(0, -1));
		}
	}

	/**
	 * Upgrade the K3 auto context tier from 256k to 1M. The Kimi backend
	 * upgrades the prompt cache seamlessly, so no context is lost or
	 * compacted. Returns true when the upgrade was applied.
	 */
	private _tryUpgradeK3ContextTier(): boolean {
		const model = this.model;
		if (!model || !isK3256kTier(model)) return false;
		const upgraded = deriveK3ContextTierModel(model, K3_UPGRADE_CUTOFF_TOKENS + 1);
		this.agent.setModel(upgraded);
		this._emit({
			type: "context_window_upgrade",
			provider: upgraded.provider,
			modelId: upgraded.id,
			fromContextWindow: K3_256K_CONTEXT_WINDOW,
			toContextWindow: K3_1M_CONTEXT_WINDOW,
		});
		return true;
	}

	/**
	 * Start an auto-compaction while tracking it, so a concurrent check that
	 * arrives during the run can await it instead of starting a competing one.
	 * The tracking flag clears when this specific run settles (even on error,
	 * since _runAutoCompaction swallows its own failures).
	 */
	private _trackAutoCompaction(
		reason: "overflow" | "threshold",
		willRetry: boolean,
		requestWillFollow = false,
	): Promise<void> {
		const run = this._runAutoCompaction(reason, willRetry, requestWillFollow);
		this._autoCompactionInFlight = run;
		void run
			.catch(() => undefined)
			.finally(() => {
				if (this._autoCompactionInFlight === run) {
					this._autoCompactionInFlight = undefined;
				}
			});
		return run;
	}

	/**
	 * Internal: Run auto-compaction with events.
	 */
	private async _runAutoCompaction(
		reason: "overflow" | "threshold",
		willRetry: boolean,
		requestWillFollow = false,
	): Promise<void> {
		const settings = this.settingsManager.getCompactionSettings();
		const compactionInputClearGeneration = this._compactionInputClearGeneration;
		this._cancelAutomaticContinuations();
		this._compactionInputHandoffStartedRun = false;
		// A previous compaction may still be draining input whose preparation is
		// awaiting an extension hook. Invalidate that drain before installing the
		// new hold so its operations re-hold instead of dispatching against this
		// compaction's pre-replacement context.
		this._compactionInputDrainGeneration++;
		this._compactionInputDraining = false;
		this._compactionInputDrainPromise = undefined;
		const abortController = new AbortController();
		const autoCompactionGeneration = ++this._autoCompactionGeneration;
		this._autoCompactionAbortController = abortController;

		// Set the session hold before notifying listeners: a start-event listener can
		// submit input synchronously, and that input must not reach the old context.
		this._beginCompactionInputHold();
		let compactionInstalled = false;

		try {
			// Keep notification inside the cleanup region: a synchronous listener
			// exception must reject held input and clear the hold/controller.
			this._emit({ type: "auto_compaction_start", reason });
			if (!this.model) {
				this._emitAutoCompactionEnd({
					type: "auto_compaction_end",
					result: undefined,
					aborted: false,
					willRetry: requestWillFollow,
				});
				return;
			}

			const apiKey = await this._modelRegistry.getApiKey(this.model);
			if (!this._isAutoCompactionCurrent(abortController, autoCompactionGeneration)) return;
			if (!apiKey) {
				this._emitAutoCompactionEnd({
					type: "auto_compaction_end",
					result: undefined,
					aborted: false,
					willRetry: requestWillFollow,
				});
				return;
			}

			const pathEntries = this.sessionManager.getBranch();

			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) {
				this._emitAutoCompactionEnd({
					type: "auto_compaction_end",
					result: undefined,
					aborted: false,
					willRetry: requestWillFollow,
				});
				return;
			}

			let extensionCompaction: CompactionResult | undefined;
			let fromExtension = false;

			if (this._extensionRunner?.hasHandlers("session_before_compact")) {
				const extensionResult = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions: undefined,
					signal: abortController.signal,
				})) as SessionBeforeCompactResult | undefined;
				if (!this._isAutoCompactionCurrent(abortController, autoCompactionGeneration)) return;

				if (extensionResult?.cancel) {
					this._emitAutoCompactionEnd({
						type: "auto_compaction_end",
						result: undefined,
						aborted: true,
						willRetry: requestWillFollow,
					});
					return;
				}

				if (extensionResult?.compaction) {
					extensionCompaction = extensionResult.compaction;
					fromExtension = true;
				}
			}

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				details = extensionCompaction.details;
			} else {
				// Generate compaction result
				const compactResult = await compact(
					preparation,
					this.model,
					apiKey,
					undefined,
					abortController.signal,
					this.sessionId,
				);
				summary = compactResult.summary;
				firstKeptEntryId = compactResult.firstKeptEntryId;
				tokensBefore = compactResult.tokensBefore;
				details = compactResult.details;
			}

			if (!this._isAutoCompactionCurrent(abortController, autoCompactionGeneration)) return;

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension);
			const newEntries = this.sessionManager.getEntries();
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.replaceMessages(sessionContext.messages);
			compactionInstalled = true;
			// Re-derive the K3 context tier: the compacted context is small again,
			// so the session returns to the cheaper 256k wire tier.
			if (this.model) {
				this.agent.setModel(this._applyContextTier(this.model));
			}

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
				});
			}
			if (!this._isAutoCompactionCurrent(abortController, autoCompactionGeneration)) return;

			const result: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				details,
			};

			// Rebuilding from persisted entries can reintroduce the assistant error
			// that triggered compaction. It is historical evidence, not valid retry
			// context, regardless of how the compaction was classified. Earlier errors
			// from the same request come back too: an auto-retry removes each failed
			// attempt from the context but keeps it in the session, so a retried request
			// that was then rejected for its size ends in several errors. Drop them all,
			// so the context ends where the failed request started, as before compaction.
			let removedTrailingError = false;
			const rebuiltMessages = this.agent.state.messages;
			let keptLength = rebuiltMessages.length;
			while (keptLength > 0) {
				const rebuiltTail = rebuiltMessages[keptLength - 1];
				if (rebuiltTail.role !== "assistant" || (rebuiltTail as AssistantMessage).stopReason !== "error") break;
				keptLength--;
			}
			if (keptLength < rebuiltMessages.length) {
				this.agent.replaceMessages(rebuiltMessages.slice(0, keptLength));
				removedTrailingError = true;
			}

			const messages = this.agent.state.messages;
			const tail = messages[messages.length - 1];
			const hasQueuedMessages = this.agent.hasQueuedMessages();
			const hasResumableTail = tail !== undefined && tail.role !== "assistant";
			const shouldContinue =
				!requestWillFollow &&
				messages.length > 0 &&
				(hasQueuedMessages ||
					(hasResumableTail && (removedTrailingError || willRetry || settings.continueAfterAutoCompaction)));
			const nextRequestWillFollow = requestWillFollow || shouldContinue;

			// Emit after deciding continuation so frontends can attach input queued
			// during compaction to the imminent request instead of starting a rival run.
			this._emitAutoCompactionEnd(
				{
					type: "auto_compaction_end",
					result,
					aborted: false,
					willRetry: nextRequestWillFollow,
				},
				compactionInstalled,
			);
			// An end-event listener may synchronously cancel this compaction. Do
			// not capture the new generation and schedule stale continuation work.
			if (!this._isAutoCompactionCurrent(abortController, autoCompactionGeneration)) return;
			// A non-empty clear in that listener also supersedes the continuation that
			// has not been scheduled yet. Empty clears deliberately leave it intact.
			if (compactionInputClearGeneration !== this._compactionInputClearGeneration) {
				this._cancelAutomaticContinuations();
				this._resolveRecoveryAfterAgentEvents();
				return;
			}

			if (shouldContinue) {
				this._scheduleAutomaticContinuation(
					"Agent failed to continue after compaction",
					() => this._waitForCompactionInputHandoff(),
					true,
				);
			}
		} catch (error) {
			if (!this._isAutoCompactionCurrent(abortController, autoCompactionGeneration)) return;
			const errorMessage = error instanceof Error ? error.message : "compaction failed";
			this._emitAutoCompactionEnd(
				{
					type: "auto_compaction_end",
					result: undefined,
					aborted: false,
					willRetry: requestWillFollow,
					errorMessage:
						reason === "overflow"
							? `Context overflow recovery failed: ${errorMessage}`
							: `Auto-compaction failed: ${errorMessage}`,
				},
				compactionInstalled,
			);
		} finally {
			// A stale run must never clear or release the next session's hold.
			if (
				this._autoCompactionAbortController === abortController &&
				this._autoCompactionGeneration === autoCompactionGeneration
			) {
				this._autoCompactionAbortController = undefined;
				this._compactionInputHoldActive = false;
				if (compactionInstalled) {
					if (this._compactionInputDraining || this._compactionInputQueue.length > 0) {
						this._releaseCompactionInputs();
					}
				} else {
					this._rejectCompactionInputs(new Error("Auto-compaction did not complete"));
					this._clearCompactionOrderingWhenIdle();
				}
			}
		}
	}

	/**
	 * Toggle auto-compaction setting.
	 */
	setAutoCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionEnabled(enabled);
	}

	/** Whether auto-compaction is enabled */
	get autoCompactionEnabled(): boolean {
		// The unattended roles must be able to keep working in their existing sessions.
		return this._automation?.restrictsTools === true || this.settingsManager.getCompactionEnabled();
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		if (bindings.uiContext !== undefined) {
			this._extensionUIContext = bindings.uiContext;
		}
		if (bindings.commandContextActions !== undefined) {
			this._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.shutdownHandler !== undefined) {
			this._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this._extensionErrorListener = bindings.onError;
		}

		if (this._extensionRunner) {
			this._applyExtensionBindings(this._extensionRunner);
			await this._extensionRunner.emit({ type: "session_start" });
			await this.extendResourcesFromExtensions("startup");
		}
	}

	private async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		if (!this._extensionRunner?.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths, promptPaths, themePaths } = await this._extensionRunner.emitResourcesDiscover(
			this._cwd,
			reason,
		);

		if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
			promptPaths: this.buildExtensionResourcePaths(promptPaths),
			themePaths: this.buildExtensionResourcePaths(themePaths),
		};

		this._resourceLoader.extendResources(extensionPaths);
		this._baseSystemPrompt = this._rebuildSystemPrompt(this.getActiveToolNames());
		this.agent.setSystemPrompt(this._baseSystemPrompt);
	}

	private buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = entry.extensionPath.startsWith("<") ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	private getExtensionSourceLabel(extensionPath: string): string {
		if (extensionPath.startsWith("<")) {
			return `extension:${extensionPath.replace(/[<>]/g, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(/\.(ts|js)$/, "");
		return `extension:${name}`;
	}

	private _applyExtensionBindings(runner: ExtensionRunner): void {
		this._bindExtensionUIContext(runner);
		runner.bindCommandContext(this._extensionCommandContextActions);

		this._extensionErrorUnsubscriber?.();
		this._extensionErrorUnsubscriber = this._extensionErrorListener
			? runner.onError(this._extensionErrorListener)
			: undefined;
	}

	/** Unattended roles get a UI that never waits for a person; every other session gets the host UI. */
	private _bindExtensionUIContext(runner: ExtensionRunner): void {
		runner.setUIContext(this._extensionUIContext);
		if (this._unattendedRole || this._automation?.restrictsTools) {
			runner.setUIContext(unattendedUIContext(runner.getUIContext(), (request) => this._requestInput(request)));
		}
	}

	private _requestInput(request: AutomationInputRequest): void {
		this._inputRequests.push(request);
		if (this._automationTurn) this._automationTurn.inputRequested = true;
	}

	private _refreshCurrentModelFromRegistry(): void {
		const currentModel = this.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = this._modelRegistry.find(currentModel.provider, currentModel.id);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		this.agent.setModel(this._applyContextTier(refreshedModel));
		this._refreshThinkingDisplay(refreshedModel);
	}

	private _bindExtensionCore(runner: ExtensionRunner): void {
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const templates: SlashCommandInfo[] = this.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: template.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this._resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...templates, ...skills];
		};

		runner.bindCore(
			{
				sendMessage: (message, options) => {
					this.sendCustomMessage(message, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				sendUserMessage: (content, options) => {
					this.sendUserMessage(content, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_user_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				appendEntry: (customType, data) => {
					this.sessionManager.appendCustomEntry(customType, data);
				},
				setSessionName: (name) => {
					this.setSessionName(name);
				},
				getSessionName: () => {
					return this.sessionManager.getSessionName();
				},
				setLabel: (entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				setActiveTools: (toolNames) => this.setActiveToolsByName(toolNames),
				refreshTools: () => this._refreshToolRegistry(),
				getCommands,
				setModel: async (model) => {
					const key = await this.modelRegistry.getApiKey(model);
					if (!key) return false;
					await this.setModel(model);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => this.setThinkingLevel(level),
			},
			{
				getModel: () => this.model,
				isIdle: () => !this.isStreaming,
				abort: () => this.abort(),
				hasPendingMessages: () => this.pendingMessageCount > 0,
				shutdown: () => {
					this._extensionShutdownHandler?.();
				},
				getContextUsage: () => this.getContextUsage(),
				compact: (options) => {
					void (async () => {
						try {
							const result = await this.compact(options?.customInstructions);
							options?.onComplete?.(result);
						} catch (error) {
							const err = error instanceof Error ? error : new Error(String(error));
							options?.onError?.(err);
						}
					})();
				},
				getSystemPrompt: () => this.systemPrompt,
			},
			{
				registerProvider: (name, config) => {
					this._modelRegistry.registerProvider(name, config);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					this._modelRegistry.unregisterProvider(name);
					this._refreshCurrentModelFromRegistry();
				},
			},
		);
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		const previousRegistryNames = new Set(this._toolRegistry.keys());
		const previousActiveToolNames = this.getActiveToolNames();

		const registeredTools = this._extensionRunner?.getAllRegisteredTools() ?? [];
		const allCustomTools = [
			...registeredTools,
			...this._customTools.map((definition) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			})),
		];
		const automationExtras =
			this._automation?.role === "setup"
				? this._automation.createSetupExtras(() =>
						this.getAllTools()
							.map(({ name }) => name)
							.filter((name) => !automationSetupToolNames.includes(name) && !this._isToolDisabled(name)),
					)
				: this._automation?.role === "guard"
					? this._automation.createGuardExtras((decision) => {
							const turn = this._automationTurn;
							if (!turn || turn.abort.signal.aborted) throw new Error("Guard review is not active");
							if (turn.decision) throw new Error("Guard review already has a decision");
							turn.decision = decision;
						})
					: {};
		const definitionRegistry = new Map<string, ToolDefinitionEntry>(
			Array.from(this._baseToolDefinitions.entries()).map(([name, definition]) => [
				name,
				{
					definition,
					sourceInfo: createSyntheticSourceInfo(`<builtin:${name}>`, { source: "builtin" }),
				},
			]),
		);
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition,
				sourceInfo: tool.sourceInfo,
			});
		}
		for (const [name, definition] of Object.entries(automationExtras)) {
			definitionRegistry.set(name, {
				definition,
				sourceInfo: createSyntheticSourceInfo(`<automation:${name}>`, { source: "builtin" }),
			});
		}
		this._toolDefinitions = definitionRegistry;
		this._toolPromptSnippets = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const snippet = this._normalizePromptSnippet(definition.promptSnippet);
					return snippet ? ([definition.name, snippet] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string] => entry !== undefined),
		);
		this._toolPromptGuidelines = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
					return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
		);
		const wrappedExtensionTools = this._extensionRunner
			? wrapRegisteredTools(allCustomTools, this._extensionRunner)
			: [];

		// Give base tools a per-execution extension context so built-ins like
		// ask_user can reach ctx.ui. createContext() snapshots hasUI at call time,
		// so print/RPC-without-host modes degrade to the no-op UI (hasUI === false).
		const baseToolCtxFactory = this._extensionRunner
			? () => (this._extensionRunner as ExtensionRunner).createContext()
			: undefined;
		const toolRegistry = new Map(
			Array.from(this._baseToolDefinitions.values()).map((definition) => [
				definition.name,
				wrapToolDefinition(definition, baseToolCtxFactory),
			]),
		);
		for (const tool of wrappedExtensionTools as AgentTool[]) {
			toolRegistry.set(tool.name, tool);
		}
		for (const definition of Object.values(automationExtras)) {
			toolRegistry.set(definition.name, wrapToolDefinition(definition, baseToolCtxFactory));
		}
		this._toolRegistry = toolRegistry;

		const nextActiveToolNames = options?.activeToolNames
			? [...options.activeToolNames]
			: [...previousActiveToolNames];

		if (options?.includeAllExtensionTools) {
			for (const tool of wrappedExtensionTools) {
				nextActiveToolNames.push(tool.name);
			}
		} else if (!options?.activeToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (!previousRegistryNames.has(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}

		this.setActiveToolsByName([...new Set(nextActiveToolNames)]);
	}

	private _getBaseToolDefinitions() {
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		return this._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: createAllToolDefinitions(this._cwd, {
					read: { autoResizeImages },
					bash: { commandPrefix: shellCommandPrefix },
					skill: {
						getSkills: () => this._getFilteredSkills(),
						getSessionId: () => this.sessionId,
					},
					tasks: {
						onUpdate: (tasks) => {
							const completed = tasks.filter((t) => t.status === "completed").length;
							const inProgressTask = tasks.find((t) => t.status === "in_progress");
							const result = {
								taskCount: tasks.length,
								completed,
								inProgress: inProgressTask?.title,
							};
							// Commit state and emit event. Emit is fire-and-forget —
							// don't let a TUI render error crash the tool call.
							this._tasks = tasks;
							try {
								this._emit({ type: "tasks_update", tasks: this._tasks });
							} catch {
								// Swallow emit errors (e.g. TUI rendering failures)
							}
							return result;
						},
					},
					suggestNext: {
						onSuggest: (command) => {
							try {
								this._emit({ type: "suggest_next", command });
							} catch {
								// Swallow emit errors
							}
						},
					},
					subagent: {
						subagentSessionsDir: this.subagentSessionsDir,
						parentProvider: () => this.model?.provider,
						parentModel: () => this.model?.id,
						parentSessionFile: () => this.sessionFile,
						parentSessionId: () => this.sessionId,
						singleModelMode: () => this.settingsManager.getSingleModelMode(),
						modelRegistry: this._modelRegistry,
						getAgentModelsForAgent: (name: string) => this.settingsManager?.getAgentModelsForAgent(name),
						defaultThinkingLevel: () => this.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL,
						maxConcurrentSubagents: this._maxConcurrentSubagents,
						concurrencyGate: this._subagentConcurrencyGate,
						arbitrate: (request, signal) => this._dispatchArbiter.arbitrate(request, signal),
						onArbitration: (event) => {
							this.sessionManager.appendCustomEntry("subagent_arbitration", event);
							this._emit(event);
						},
						onBackgroundStart: (agentId, agentType, taskSummary, sessionDir) => {
							this._automationTurn?.pendingBackgroundEnds.add(agentId);
							this._emit({ type: "background_agent_start", agentId, agentType, taskSummary, sessionDir });
						},
						onBackgroundComplete: (agentId, result, cancelled) => {
							this._handleBackgroundComplete(agentId, result, cancelled);
						},
						onBackgroundEvent: (agentId, event) => {
							this._emit({ type: "background_agent_event", agentId, event });
						},
					},
				});
	}

	private _buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		this._baseToolDefinitions = new Map(
			Object.entries(this._getBaseToolDefinitions()).map(([name, tool]) => [name, tool as ToolDefinition]),
		);

		const extensionsResult = this._resourceLoader.getExtensions();
		if (options.flagValues) {
			for (const [name, value] of options.flagValues) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		// The runner also owns the cross-surface UI context used by built-in
		// tools such as ask_user. Create it even when no third-party extensions
		// are loaded; otherwise ordinary TUI/Dashboard sessions give base tools
		// no ctx.ui and ask_user can never open its dialog.
		this._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			this.sessionManager,
			this._modelRegistry,
		);
		if (this._extensionRunnerRef) {
			this._extensionRunnerRef.current = this._extensionRunner;
		}
		if (this._extensionRunner) {
			this._bindExtensionCore(this._extensionRunner);
			this._applyExtensionBindings(this._extensionRunner);
		}

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: [
					"read",
					"bash",
					"edit",
					"write",
					"grep",
					"find",
					"ls",
					"web_search",
					"web_fetch",
					"subagent",
					"wait",
					"watch_github_ci",
					"search",
					"ask_user",
					"skill",
					"tasks_update",
					"suggest_next",
				];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		this._refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	async reload(): Promise<void> {
		// Refresh and validate prompt configuration before tearing down the active runtime.
		// A bad external edit must leave the current prompt and extension runtime usable.
		this.settingsManager.reload();
		this._modelRegistry.refresh();
		const modelRegistryError = this._modelRegistry.getError();
		if (modelRegistryError) {
			throw new Error(modelRegistryError);
		}
		if (this.model) {
			this._validateModelPromptSettings(this.model);
		}

		if (this._automation) {
			this.invalidateAutomationDraft();
			if (this.model && this._automation.restrictsTools) {
				await resolveAutomationModel(this._modelRegistry, { provider: this.model.provider, model: this.model.id });
			}
			this._refreshCurrentModelFromRegistry();
		}

		const previousFlagValues = this._extensionRunner?.getFlagValues();
		await this._extensionRunner?.emit({ type: "session_shutdown" });
		resetApiProviders();
		await this._resourceLoader.reload();
		this._buildRuntime({
			activeToolNames: this.getActiveToolNames(),
			flagValues: previousFlagValues,
			includeAllExtensionTools: true,
		});

		const hasBindings =
			this._extensionUIContext ||
			this._extensionCommandContextActions ||
			this._extensionShutdownHandler ||
			this._extensionErrorListener;
		if (this._extensionRunner && hasBindings) {
			await this._extensionRunner.emit({ type: "session_start" });
			await this.extendResourcesFromExtensions("reload");
		}

		// After reload completes, surface any resource diagnostics to the session
		this.warnResourceDiagnostics(this._resourceLoader);
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	private _isRetryableError(message: AssistantMessage): boolean {
		if (message.stopReason !== "error" || !message.errorMessage) return false;

		// Safety refusals are declined again on the same model and context, and their
		// provider-supplied explanation is free text that could match the patterns below.
		if (message.refusal) return false;

		// Context overflow is handled by compaction, not retry
		const contextWindow = this.model?.contextWindow ?? 0;
		if (isContextOverflow(message, contextWindow)) return false;

		const err = message.errorMessage;
		// Match: overloaded_error, provider returned error, rate limit, 429, throttling (Bedrock: "Too many tokens, please wait before trying again."), 500, 502, 503, 504, service unavailable, network/connection errors, fetch failed, terminated, retry delay exceeded
		return /overloaded|provider.?returned.?error|rate.?limit|too many requests|429|throttl|wait before trying again|500|502|503|504|service.?unavailable|server.?error|internal.?error|network.?error|connection.?error|connection.?refused|other side closed|fetch failed|ended without|upstream.?connect|reset before headers|socket hang up|timed? out|timeout|terminated|retry delay/i.test(
			err,
		);
	}

	/**
	 * Handle retryable errors with exponential backoff.
	 * @returns true if retry was initiated, false if max retries exceeded or disabled
	 */
	private async _handleRetryableError(message: AssistantMessage): Promise<boolean> {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) {
			this._resolveRetry();
			return false;
		}

		// Retry promise is created synchronously in _handleAgentEvent for agent_end.
		// Keep a defensive fallback here in case a future refactor bypasses that path.
		if (!this._retryPromise) {
			this._retryPromise = new Promise((resolve) => {
				this._retryResolve = resolve;
			});
		}

		this._retryAttempt++;

		if (this._retryAttempt > settings.maxRetries) {
			// Max retries exceeded, emit final failure and reset
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt: this._retryAttempt - 1,
				finalError: message.errorMessage,
			});
			this._retryAttempt = 0;
			this._resolveRetry(); // Resolve so prompt() stops waiting for the retry
			return false;
		}

		const delayMs = settings.baseDelayMs * 2 ** (this._retryAttempt - 1);

		this._emit({
			type: "auto_retry_start",
			attempt: this._retryAttempt,
			maxAttempts: settings.maxRetries,
			delayMs,
			errorMessage: message.errorMessage || "Unknown error",
		});

		// Remove error message from agent state (keep in session for history)
		const messages = this.agent.state.messages;
		if (messages.length > 0 && messages[messages.length - 1].role === "assistant") {
			this.agent.replaceMessages(messages.slice(0, -1));
		}

		// Wait with exponential backoff (abortable)
		this._retryAbortController = new AbortController();
		try {
			await sleep(delayMs, this._retryAbortController.signal);
		} catch {
			// Aborted during sleep - emit end event so UI can clean up
			const attempt = this._retryAttempt;
			this._retryAttempt = 0;
			this._retryAbortController = undefined;
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt,
				finalError: "Retry cancelled",
			});
			this._resolveRetry();
			return false;
		}
		this._retryAbortController = undefined;

		// Retry via continue() - use setTimeout to break out of event handler chain
		setTimeout(() => {
			this.agent.continue().catch((err) => {
				// Retry failed — surface to session so user knows
				this.warnInSession(`Agent retry failed: ${err instanceof Error ? err.message : String(err)}`);
			});
		}, 0);

		return true;
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		this._retryAbortController?.abort();
		// Note: _retryAttempt is reset in the catch block of _autoRetry
		this._resolveRetry();
	}

	/**
	 * Wait until the session stops continuing on its own: an in-progress auto-retry (its backoff and the
	 * retried run) and automatic context recovery (compact-and-retry after an overflow, and the continued
	 * run). Either can lead to the other, so wait until neither is pending.
	 * Returns immediately if neither is in progress.
	 */
	private async _waitForAutomaticFollowUps(): Promise<void> {
		for (;;) {
			const pending = this._retryPromise ?? this._recoveryPromise;
			if (!pending) return;
			await pending;
		}
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._retryPromise !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.operations Custom BashOperations for remote execution
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; operations?: BashOperations },
	): Promise<BashResult> {
		this._bashAbortController = new AbortController();

		// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
		const prefix = this.settingsManager.getShellCommandPrefix();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;

		try {
			const result = options?.operations
				? await executeBashWithOperations(resolvedCommand, process.cwd(), options.operations, {
						onChunk,
						signal: this._bashAbortController.signal,
					})
				: await executeBashCommand(resolvedCommand, {
						onChunk,
						signal: this._bashAbortController.signal,
					});

			this.recordBashResult(command, result, options);
			return result;
		} finally {
			this._bashAbortController = undefined;
		}
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and by extensions that handle bash execution themselves.
	 */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			fullOutputPath: result.fullOutputPath,
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
		if (this.isStreaming) {
			// Queue for later - will be flushed on agent_end
			this._pendingBashMessages.push(bashMessage);
		} else {
			// Add to agent state immediately
			this.agent.appendMessage(bashMessage);

			// Save to session
			this.sessionManager.appendMessage(bashMessage);
		}
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		this._bashAbortController?.abort();
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortController !== undefined;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	/**
	 * Whether deferred cancellation notices can be appended now without landing inside
	 * work that is still changing the transcript. Not while the agent streams, while
	 * earlier agent events are still being processed or persisted (the session log would
	 * get the notice ahead of them), while an auto-retry is pending (its backoff or the
	 * retried run), or while compaction or branch summarization runs.
	 */
	private _canDeliverCancellationNotices(): boolean {
		return !this.agent.state.isStreaming && this._agentEventsInFlight === 0 && !this.isRetrying && !this.isCompacting;
	}

	/**
	 * Append deferred background-agent cancellation notices to agent state and the session
	 * log, in arrival order, and render them, if the parent is idle (see
	 * `_canDeliverCancellationNotices`). Otherwise they stay queued. They are retried after
	 * each processed agent event (`_processAgentEvent`), before the next prompt, and after manual compaction or
	 * branch navigation. Never triggers a response.
	 */
	private _flushPendingCancellationNotices(): void {
		if (this._pendingCancellationNotices.length === 0 || !this._canDeliverCancellationNotices()) return;
		this._appendPendingCancellationNotices();
	}

	private _appendPendingCancellationNotices(): void {
		while (this._pendingCancellationNotices.length > 0) {
			const message = this._pendingCancellationNotices.shift()!;
			this.agent.appendMessage(message);
			this.sessionManager.appendMessage(message);
			this._emit({ type: "message_start", message });
			this._emit({ type: "message_end", message });
		}
	}

	/**
	 * Persist cancellation notices still deferred for the current session before it is replaced
	 * (new session, resume/switch, fork). The run they wait on will never end in this
	 * session, so they are written now instead of being dropped. First every event that session
	 * already produced is processed, so the notices land after the last message it persisted.
	 *
	 * Callers that abort the run first (new session, switch) get a normal append to agent state
	 * and the log. A fork keeps the run going, so if it is still streaming the notices are only
	 * written to the outgoing session's log. Live context is rebuilt from the fork, and must
	 * not get a user message between a tool call and its result.
	 */
	private async _persistPendingCancellationNoticesBeforeSessionChange(): Promise<void> {
		if (this._pendingCancellationNotices.length === 0) return;
		await this._agentEventQueue.catch(() => undefined);
		if (this.agent.state.isStreaming) {
			for (const message of this._pendingCancellationNotices.splice(0)) {
				this.sessionManager.appendMessage(message);
			}
			return;
		}
		this._appendPendingCancellationNotices();
	}

	/**
	 * Flush pending bash messages to agent state and session.
	 * Called after agent turn completes to maintain proper message ordering.
	 */
	private _flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;

		for (const bashMessage of this._pendingBashMessages) {
			// Add to agent state
			this.agent.appendMessage(bashMessage);

			// Save to session
			this.sessionManager.appendMessage(bashMessage);
		}

		this._pendingBashMessages = [];
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Switch to a different session file.
	 * Aborts current operation, loads messages, restores model/thinking.
	 * Listeners are preserved and will continue receiving events.
	 * @returns true if switch completed, false if cancelled by extension
	 */
	async switchSession(sessionPath: string): Promise<boolean> {
		const previousSessionFile = this.sessionManager.getSessionFile();

		// Emit session_before_switch event (can be cancelled)
		if (this._extensionRunner?.hasHandlers("session_before_switch")) {
			const result = (await this._extensionRunner.emit({
				type: "session_before_switch",
				reason: "resume",
				targetSessionFile: sessionPath,
			})) as SessionBeforeSwitchResult | undefined;

			if (result?.cancel) {
				return false;
			}
		}

		// Resolve and validate the target model before disconnecting or mutating the active session.
		// Prompt validation can throw for malformed settings, so it belongs in this preflight phase.
		const targetModel = SessionManager.open(sessionPath).buildSessionContext().model;
		let restoredModel: Model<any> | undefined;
		if (targetModel) {
			const availableModels = await this._modelRegistry.getAvailable();
			restoredModel = availableModels.find(
				(m) => m.provider === targetModel.provider && m.id === targetModel.modelId,
			);
			if (restoredModel) {
				this._validateModelPromptSettings(restoredModel);
			}
		}

		this._disconnectFromAgent();
		await this.abort();
		await this._persistPendingCancellationNoticesBeforeSessionChange();
		this._steeringMessages = [];
		this._followUpMessages = [];
		this._pendingNextTurnMessages = [];
		this._dispatchArbiter.clearContext();

		// Set new session
		this.sessionManager.setSessionFile(sessionPath);
		this.agent.sessionId = this.sessionManager.getSessionId();

		// Reload messages
		const sessionContext = this.sessionManager.buildSessionContext();

		// Emit session_switch event to extensions
		if (this._extensionRunner) {
			await this._extensionRunner.emit({
				type: "session_switch",
				reason: "resume",
				previousSessionFile,
			});
		}

		// Emit session event to custom tools

		this.agent.replaceMessages(sessionContext.messages);

		// Restore the preflighted model if the target session saved one that is still available.
		if (restoredModel) {
			const previousModel = this.model;
			this.agent.setModel(this._applyContextTier(restoredModel));
			this._refreshThinkingDisplay(restoredModel);
			await this._emitModelSelect(restoredModel, previousModel, "restore");
		}

		const hasThinkingEntry = this.sessionManager.getBranch().some((entry) => entry.type === "thinking_level_change");
		const defaultThinkingLevel = this.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;

		if (hasThinkingEntry) {
			// Restore thinking level if saved (setThinkingLevel clamps to model capabilities)
			this.setThinkingLevel(sessionContext.thinkingLevel as ThinkingLevel);
		} else {
			const effectiveLevel = clampThinkingLevel(this.model, defaultThinkingLevel);
			this.agent.setThinkingLevel(effectiveLevel);
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
		}

		// Refresh git state and dream timestamp for the resumed session
		this._gitRepoState = getGitRepoState(this._cwd) ?? undefined;
		this._resourceLoader.refreshDreamLastRun();
		this._baseSystemPrompt = this._rebuildSystemPrompt(this.getActiveToolNames());
		this.agent.setSystemPrompt(this._baseSystemPrompt);

		this._reconnectToAgent();
		return true;
	}

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string): void {
		this.sessionManager.appendSessionInfo(name);
		this._emit({ type: "session_name_changed", name: this.sessionName ?? "" });
	}

	/**
	 * Create a fork from a specific entry. The fork point may be any user or
	 * assistant message in the transcript; branch semantics depend on the role:
	 *
	 * - **Assistant message** -> the new branch *includes* the selected response
	 *   (and everything before it); no editor pre-fill. "Continue from this answer."
	 *   Forking at the last assistant message keeps the entire current state.
	 * - **User message** -> rewind to *before* the selected message (branch from its
	 *   parent, dropping the message and everything after it) and offer its text as
	 *   editor pre-fill. "Edit / re-ask this question."
	 *
	 * Emits before_fork/fork session events to extensions.
	 *
	 * @param entryId ID of the message entry to fork from
	 * @returns Object with:
	 *   - selectedText: The selected user message text for editor pre-fill (empty
	 *     when forking at an assistant message).
	 *   - cancelled: True if an extension cancelled the fork
	 */
	async fork(entryId: string): Promise<{ selectedText: string; cancelled: boolean }> {
		const selectedEntry = this.sessionManager.getEntry(entryId);

		if (
			!selectedEntry ||
			selectedEntry.type !== "message" ||
			(selectedEntry.message.role !== "user" && selectedEntry.message.role !== "assistant")
		) {
			throw new Error("Invalid entry ID for forking");
		}

		if (selectedEntry.message.role === "assistant") {
			// Continue-from-answer: branch from the assistant entry itself so it (and
			// everything before it) is retained. No editor pre-fill.
			//
			// Reject turns that can't be safely branched from (interrupted, or waiting
			// on tool results) — branching there would silently produce a branch that
			// doesn't match the selected turn. See _isForkableAssistant.
			if (!this._isForkableAssistant(selectedEntry.message)) {
				throw new Error(
					"Cannot fork at this assistant turn: it was interrupted or is still waiting on tool results",
				);
			}
			const { cancelled } = await this._performFork(entryId, () => {
				this.sessionManager.createBranchedSession(entryId, this.cwd);
			});
			return { selectedText: "", cancelled };
		}

		const selectedText = this._extractMessageText(selectedEntry.message.content);

		// Rewind to *before* the selected user message by branching from its parent,
		// so the selected message (and everything after it) is dropped and its text is
		// offered as editor pre-fill.
		const { cancelled } = await this._performFork(entryId, (previousSessionFile) => {
			if (!selectedEntry.parentId) {
				this.sessionManager.newSession({ parentSession: previousSessionFile, cwd: this.cwd });
			} else {
				this.sessionManager.createBranchedSession(selectedEntry.parentId, this.cwd);
			}
		});

		return { selectedText, cancelled };
	}

	/**
	 * Shared fork machinery: emit the cancellable session_before_fork event,
	 * clear pending state, create the branch via the supplied strategy, reload
	 * the conversation, and emit session_fork.
	 *
	 * @param entryId Entry the fork is anchored to (reported to extensions).
	 * @param branch Strategy that creates the branched/new session. Receives the
	 *   previous session file so callers can set it as the parent when needed.
	 */
	private async _performFork(
		entryId: string,
		branch: (previousSessionFile: string | undefined) => void,
	): Promise<{ cancelled: boolean }> {
		const previousSessionFile = this.sessionFile;

		let skipConversationRestore = false;

		// Emit session_before_fork event (can be cancelled)
		if (this._extensionRunner?.hasHandlers("session_before_fork")) {
			const result = (await this._extensionRunner.emit({
				type: "session_before_fork",
				entryId,
			})) as SessionBeforeForkResult | undefined;

			if (result?.cancel) {
				return { cancelled: true };
			}
			skipConversationRestore = result?.skipConversationRestore ?? false;
		}

		// Cancellation notices belong to the outgoing session: persist them there.
		await this._persistPendingCancellationNoticesBeforeSessionChange();

		// Clear pending messages (bound to old session state)
		this._pendingNextTurnMessages = [];

		branch(previousSessionFile);
		this.agent.sessionId = this.sessionManager.getSessionId();

		// Reload messages from entries (works for both file and in-memory mode)
		const sessionContext = this.sessionManager.buildSessionContext();

		// Emit session_fork event to extensions (after fork completes)
		if (this._extensionRunner) {
			await this._extensionRunner.emit({
				type: "session_fork",
				previousSessionFile,
			});
		}

		// Emit session event to custom tools (with reason "fork")

		if (!skipConversationRestore) {
			this.agent.replaceMessages(sessionContext.messages);
		}

		return { cancelled: false };
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike fork() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
	 * @param options.label Label to attach to the branch summary entry
	 * @returns Result with editorText (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		// Navigating mid-stream would replace agent messages during an active run,
		// corrupting the conversation state. Fail loudly instead.
		if (this.isStreaming) {
			throw new Error(
				"Cannot navigate the session tree while the agent is streaming. Abort or wait for idle first.",
			);
		}

		// A second concurrent navigation (or a compaction) would clobber the shared branch-summary
		// abort controller and interleave tree mutations. Fail loudly instead.
		if (this.isCompacting) {
			throw new Error(
				"Cannot navigate the session tree while summarization or compaction is in progress. Wait for idle first.",
			);
		}

		const oldLeafId = this.sessionManager.getLeafId();

		// No-op if already at target
		if (targetId === oldLeafId) {
			return { cancelled: false };
		}

		// Model required for summarization
		if (options.summarize && !this.model) {
			throw new Error("No model available for summarization");
		}

		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}

		// Collect entries to summarize (from old leaf to common ancestor)
		const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
			this.sessionManager,
			oldLeafId,
			targetId,
		);

		// Prepare event data - mutable so extensions can override
		let customInstructions = options.customInstructions;
		let replaceInstructions = options.replaceInstructions;
		let label = options.label;

		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
			customInstructions,
			replaceInstructions,
			label,
		};

		// Set up abort controller for summarization. Cleared in the finally below on every
		// exit path (throws, cancel returns, summary abort, success) so isCompacting cannot
		// be left wedged true after an early exit.
		this._branchSummaryAbortController = new AbortController();
		try {
			let extensionSummary: { summary: string; details?: unknown } | undefined;
			let fromExtension = false;

			// Emit session_before_tree event
			if (this._extensionRunner?.hasHandlers("session_before_tree")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_tree",
					preparation,
					signal: this._branchSummaryAbortController.signal,
				})) as SessionBeforeTreeResult | undefined;

				if (result?.cancel) {
					return { cancelled: true };
				}

				if (result?.summary && options.summarize) {
					extensionSummary = result.summary;
					fromExtension = true;
				}

				// Allow extensions to override instructions and label
				if (result?.customInstructions !== undefined) {
					customInstructions = result.customInstructions;
				}
				if (result?.replaceInstructions !== undefined) {
					replaceInstructions = result.replaceInstructions;
				}
				if (result?.label !== undefined) {
					label = result.label;
				}
			}

			// Run default summarizer if needed
			let summaryText: string | undefined;
			let summaryDetails: unknown;
			if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
				const model = this.model!;
				const apiKey = await this._modelRegistry.getApiKey(model);
				if (!apiKey) {
					throw new Error(`No API key for ${model.provider}`);
				}
				const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
				const result = await generateBranchSummary(entriesToSummarize, {
					model,
					apiKey,
					signal: this._branchSummaryAbortController.signal,
					customInstructions,
					replaceInstructions,
					reserveTokens: branchSummarySettings.reserveTokens,
					sessionId: this.sessionId,
				});
				if (result.aborted) {
					return { cancelled: true, aborted: true };
				}
				if (result.error) {
					throw new Error(result.error);
				}
				summaryText = result.summary;
				summaryDetails = {
					readFiles: result.readFiles || [],
					modifiedFiles: result.modifiedFiles || [],
				};
			} else if (extensionSummary) {
				summaryText = extensionSummary.summary;
				summaryDetails = extensionSummary.details;
			}

			// Re-check after extension/summarization awaits: prompt dispatch can start streaming
			// while we yielded (same race class guarded in the prompt path), and the mutation
			// block below must not replace messages during an active run.
			if (this.isStreaming) {
				throw new Error(
					"Cannot navigate the session tree while the agent is streaming. Abort or wait for idle first.",
				);
			}

			// Determine the new leaf position based on target type
			let newLeafId: string | null;
			let editorText: string | undefined;

			if (targetEntry.type === "message" && targetEntry.message.role === "user") {
				// User message: leaf = parent (null if root), text goes to editor
				newLeafId = targetEntry.parentId;
				editorText = this._extractMessageText(targetEntry.message.content);
			} else if (targetEntry.type === "custom_message") {
				// Custom message: leaf = parent (null if root), text goes to editor
				newLeafId = targetEntry.parentId;
				editorText =
					typeof targetEntry.content === "string"
						? targetEntry.content
						: targetEntry.content
								.filter((c): c is { type: "text"; text: string } => c.type === "text")
								.map((c) => c.text)
								.join("");
			} else {
				// Non-user message: leaf = selected node
				newLeafId = targetId;
			}

			// Switch leaf (with or without summary)
			// Summary is attached at the navigation target position (newLeafId), not the old branch
			let summaryEntry: BranchSummaryEntry | undefined;
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;

				// Attach label to the summary entry
				if (label) {
					this.sessionManager.appendLabelChange(summaryId, label);
				}
			} else if (newLeafId === null) {
				// No summary, navigating to root - reset leaf
				this.sessionManager.resetLeaf();
			} else {
				// No summary, navigating to non-root
				this.sessionManager.branch(newLeafId);
			}

			// Attach label to target entry when not summarizing (no summary entry to label)
			if (label && !summaryText) {
				this.sessionManager.appendLabelChange(targetId, label);
			}

			// Update agent state
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.replaceMessages(sessionContext.messages);

			// Emit session_tree event
			if (this._extensionRunner) {
				await this._extensionRunner.emit({
					type: "session_tree",
					newLeafId: this.sessionManager.getLeafId(),
					oldLeafId,
					summaryEntry,
					fromExtension: summaryText ? fromExtension : undefined,
				});
			}

			// Emit to custom tools

			return { editorText, cancelled: false, summaryEntry };
		} finally {
			this._branchSummaryAbortController = undefined;
			// Deliver cancellation notices held back while the branch summary was generated.
			this._flushPendingCancellationNotices();
		}
	}

	/**
	 * Get all forkable messages (user *and* assistant) for the fork selector.
	 *
	 * Each entry carries its role so callers can label it and choose the right
	 * fork semantics (assistant = continue-from-answer, user = rewind + re-ask).
	 * A forkable assistant turn with no renderable text (e.g. a thinking-only
	 * turn) still appears as a fork point, with a generic label.
	 *
	 * Assistant turns that cannot be safely branched from (interrupted turns, or
	 * turns containing a tool call whose result lives in a descendant entry) are
	 * excluded — see _isForkableAssistant.
	 */
	getForkableMessages(): Array<{ entryId: string; text: string; role: "user" | "assistant" }> {
		const entries = this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string; role: "user" | "assistant" }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			const role = entry.message.role;
			if (role !== "user" && role !== "assistant") continue;

			const text = this._extractMessageText(entry.message.content);
			if (role === "user") {
				// Preserve existing behavior: skip empty user messages.
				if (text) result.push({ entryId: entry.id, text, role });
			} else {
				// Only offer assistant turns that can be safely branched from.
				if (!this._isForkableAssistant(entry.message as AssistantMessage)) continue;
				result.push({ entryId: entry.id, text: text || "(assistant response)", role });
			}
		}

		return result;
	}

	/**
	 * Whether an assistant turn can be safely used as a fork point.
	 *
	 * Forking anchors on the entry's ancestors only (SessionManager.getBranch
	 * walks parentId upward), and errored/aborted turns are dropped by
	 * transformMessages() before every request. Two kinds of assistant turn
	 * therefore produce a branch that silently does NOT match what was selected:
	 *
	 * - stopReason "error"/"aborted": transformMessages() skips the turn, so the
	 *   reply vanishes from context on the next request (defeating "continue from
	 *   this answer", and risking back-to-back user messages on strict providers).
	 * - turns containing tool calls: their tool results are *descendant* entries a
	 *   branch cannot include, so transformMessages() substitutes a fabricated
	 *   "No result provided" (isError) result — telling the model a successful
	 *   tool call failed.
	 *
	 * A completed answer (the intended "continue from here" target) has a terminal
	 * stopReason and no unresolved tool calls, so it passes.
	 */
	private _isForkableAssistant(message: AssistantMessage): boolean {
		if (message.stopReason === "error" || message.stopReason === "aborted") return false;
		if (Array.isArray(message.content) && message.content.some((c) => c.type === "toolCall")) return false;
		return true;
	}

	private _extractMessageText(content: string | Array<{ type: string; text?: string }>): string {
		if (typeof content === "string") return content;
		if (Array.isArray(content)) {
			return content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("");
		}
		return "";
	}

	/**
	 * Get session statistics.
	 */
	getSessionStats(): SessionStats {
		const state = this.state;
		const userMessages = state.messages.filter((m) => m.role === "user").length;
		const assistantMessages = state.messages.filter((m) => m.role === "assistant").length;
		const toolResults = state.messages.filter((m) => m.role === "toolResult").length;

		let toolCalls = 0;
		let totalInput = 0;
		let totalOutput = 0;
		let totalCacheRead = 0;
		let totalCacheWrite = 0;
		let totalCost = 0;

		for (const message of state.messages) {
			if (message.role === "assistant") {
				const assistantMsg = message as AssistantMessage;
				toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
				totalInput += assistantMsg.usage.input;
				totalOutput += assistantMsg.usage.output;
				totalCacheRead += assistantMsg.usage.cacheRead;
				totalCacheWrite += assistantMsg.usage.cacheWrite;
				totalCost += assistantMsg.usage.cost.total;
			}
		}

		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages: state.messages.length,
			tokens: {
				input: totalInput,
				output: totalOutput,
				cacheRead: totalCacheRead,
				cacheWrite: totalCacheWrite,
				total: totalInput + totalOutput + totalCacheRead + totalCacheWrite,
			},
			cost: totalCost,
			contextUsage: this.getContextUsage(),
		};
	}

	getContextUsage(): ContextUsage | undefined {
		const model = this.model;
		if (!model) return undefined;

		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;

		// After compaction, the last assistant usage reflects pre-compaction context size.
		// We can only trust usage from an assistant that responded after the latest compaction.
		// Until then, estimate every rebuilt message independently so the stale kept
		// assistant usage cannot leak into the current context value.
		const branchEntries = this.sessionManager.getBranch();
		const latestCompaction = getLatestCompactionEntry(branchEntries);

		if (latestCompaction) {
			// Check if there's a valid assistant usage after the compaction boundary.
			const compactionIndex = branchEntries.lastIndexOf(latestCompaction);
			let hasPostCompactionUsage = false;
			for (let i = branchEntries.length - 1; i > compactionIndex; i--) {
				const entry = branchEntries[i];
				if (entry.type === "message" && entry.message.role === "assistant") {
					const assistant = entry.message;
					if (assistant.stopReason !== "aborted" && assistant.stopReason !== "error") {
						const contextTokens = calculateContextTokens(assistant.usage);
						if (contextTokens > 0) hasPostCompactionUsage = true;
						break;
					}
				}
			}

			if (!hasPostCompactionUsage) {
				const tokens = this.messages.reduce((total, message) => total + estimateTokens(message), 0);
				return { tokens, contextWindow, percent: (tokens / contextWindow) * 100 };
			}
		}

		const estimate = estimateContextTokens(this.messages);
		return {
			tokens: estimate.tokens,
			contextWindow,
			percent: (estimate.tokens / contextWindow) * 100,
		};
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @returns Path to exported file
	 */
	async exportToHtml(outputPath?: string): Promise<string> {
		const themeName = this.settingsManager.getTheme();

		// Create tool renderer if we have an extension runner (for custom tool HTML rendering)
		const toolRenderer: ToolHtmlRenderer = createToolHtmlRenderer({
			getToolDefinition: (name) => this.getToolDefinition(name),
			theme,
		});

		return await exportSessionToHtml(this.sessionManager, this.state, {
			outputPath,
			themeName,
			toolRenderer,
		});
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		const filePath = resolve(outputPath ?? `session-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
		const dir = dirname(filePath);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}

		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.sessionManager.getSessionId(),
			timestamp: new Date().toISOString(),
			cwd: this.sessionManager.getCwd(),
		};

		const branchEntries = this.sessionManager.getBranch();
		const lines = [JSON.stringify(header)];

		// Re-chain parentIds to form a linear sequence
		let prevId: string | null = null;
		for (const entry of branchEntries) {
			const linear = { ...entry, parentId: prevId };
			lines.push(JSON.stringify(linear));
			prevId = entry.id;
		}

		writeFileSync(filePath, `${lines.join("\n")}\n`);
		return filePath;
	}

	/**
	 * Import a JSONL session file.
	 * Copies the file into the session directory and switches to it (like /resume).
	 * @param inputPath Path to the JSONL file to import.
	 * @returns true if the session was switched successfully.
	 */
	async importFromJsonl(inputPath: string): Promise<boolean> {
		const resolved = resolve(inputPath);
		if (!existsSync(resolved)) {
			throw new Error(`File not found: ${resolved}`);
		}

		// Copy into the session directory so we don't modify the original
		const sessionDir = this.sessionManager.getSessionDir();
		if (!existsSync(sessionDir)) {
			mkdirSync(sessionDir, { recursive: true });
		}
		const destPath = join(sessionDir, basename(resolved));
		// Avoid overwriting if source and destination are the same file
		if (resolve(destPath) !== resolved) {
			copyFileSync(resolved, destPath);
		}

		return this.switchSession(destPath);
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of last assistant message.
	 * Useful for /copy command.
	 * @returns Text content, or undefined if no assistant message exists
	 */
	getLastAssistantText(): string | undefined {
		const lastAssistant = this.messages
			.slice()
			.reverse()
			.find((m) => {
				if (m.role !== "assistant") return false;
				const msg = m as AssistantMessage;
				// Skip aborted messages with no content
				if (msg.stopReason === "aborted" && msg.content.length === 0) return false;
				return true;
			});

		if (!lastAssistant) return undefined;

		let text = "";
		for (const content of (lastAssistant as AssistantMessage).content) {
			if (content.type === "text") {
				text += content.text;
			}
		}

		return text.trim() || undefined;
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner?.hasHandlers(eventType) ?? false;
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner | undefined {
		return this._extensionRunner;
	}
}
