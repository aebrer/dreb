/**
 * Interactive mode for the coding agent.
 * Handles TUI rendering and user interaction, delegating business logic to AgentSession.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@dreb/agent-core";
import type { AssistantMessage, ImageContent, Message, Model, OAuthProviderId } from "@dreb/ai";
import { supportsAdaptiveThinking } from "@dreb/ai";
import type {
	AutocompleteItem,
	EditorComponent,
	EditorTheme,
	Keybinding,
	KeyId,
	MarkdownTheme,
	OverlayHandle,
	OverlayOptions,
	SlashCommand,
} from "@dreb/tui";
import {
	CombinedAutocompleteProvider,
	type Component,
	Container,
	fuzzyFilter,
	Markdown,
	matchesKey,
	ProcessTerminal,
	Spacer,
	setKeybindings,
	Text,
	TruncatedText,
	TUI,
	visibleWidth,
} from "@dreb/tui";
import { spawn, spawnSync } from "child_process";
import { APP_NAME, getAgentDir, getAuthPath, getDebugLogPath, getUpdateInstruction, VERSION } from "../../config.js";
import {
	type AgentSession,
	type AgentSessionEvent,
	parseSkillBlock,
	promptDispatchCallback,
} from "../../core/agent-session.js";
import { BuddyManager, checkOllama } from "../../core/buddy/buddy-manager.js";
import { Rarity, Stat } from "../../core/buddy/buddy-types.js";
import { BuddyController } from "../../core/buddy/index.js";
import type { CompactionResult } from "../../core/compaction/index.js";
import { dailyCostSourcesForSession } from "../../core/daily-cost-tracker.js";
import { formatDispatchArbitrationRecord } from "../../core/dispatch-arbiter.js";
import {
	acquireDreamLock,
	buildDreamPrompt,
	cleanupDreamTmpDirs,
	parseDreamCommand,
	performDreamBackup,
	pruneOldBackups,
	resolveDreamContext,
	validateArchivePath,
	validateMemoryLinks,
} from "../../core/dream.js";
import type {
	AskRequest,
	AskResult,
	ExtensionContext,
	ExtensionRunner,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
} from "../../core/extensions/index.js";
import { FooterDataProvider, type ReadonlyFooterDataProvider } from "../../core/footer-data-provider.js";
import { type AppKeybinding, KeybindingsManager } from "../../core/keybindings.js";
import { createCompactionSummaryMessage } from "../../core/messages.js";
import { findExactModelReferenceMatch, resolveModelScope } from "../../core/model-resolver.js";
import { loadAndValidateModelRoutingGuide } from "../../core/model-routing-guide.js";
import { DefaultPackageManager } from "../../core/package-manager.js";
import type { ResourceDiagnostic } from "../../core/resource-loader.js";
import { type SessionContext, SessionManager } from "../../core/session-manager.js";
import type { SubagentArbiterSettings } from "../../core/settings-manager.js";
import { BUILTIN_SLASH_COMMANDS } from "../../core/slash-commands.js";
import type { SourceInfo } from "../../core/source-info.js";
import { restoreStderr, type StderrCallback, takeOverStderr } from "../../core/stderr-guard.js";
import { TabTitleGenerator } from "../../core/tab-title.js";
import { resolveThinkingDisplay, validateThinkingLevelForModel } from "../../core/thinking.js";
import { resolveToCwd } from "../../core/tools/path-utils.js";
import { abortBackgroundAgents, discoverAgentTypes, getRunningBackgroundAgents } from "../../core/tools/subagent.js";
import type { TruncationResult } from "../../core/tools/truncate.js";
import { copyToClipboard } from "../../utils/clipboard.js";
import { extensionForImageMimeType, readClipboardImage } from "../../utils/clipboard-image.js";
import { parseGitUrl } from "../../utils/git.js";
import {
	extractCopyableText,
	extractThinkingText,
	getMessagePreview,
	getMessageRoleLabel,
	toSingleLinePreview,
} from "../../utils/message-text.js";
import { ensureTool } from "../../utils/tools-manager.js";
import { ArminComponent } from "./components/armin.js";
import { AskWizardComponent } from "./components/ask-wizard.js";
import { AssistantMessageComponent } from "./components/assistant-message.js";
import { BashExecutionComponent } from "./components/bash-execution.js";
import { BorderedLoader } from "./components/bordered-loader.js";
import { BranchSummaryMessageComponent } from "./components/branch-summary-message.js";
import { BuddyComponent } from "./components/buddy-component.js";
import { CompactionSummaryMessageComponent } from "./components/compaction-summary-message.js";
import { type CopyMessageItem, CopySelectorComponent } from "./components/copy-selector.js";
import { CustomEditor } from "./components/custom-editor.js";
import { CustomMessageComponent } from "./components/custom-message.js";
import { DaxnutsComponent } from "./components/daxnuts.js";
import { DynamicBorder } from "./components/dynamic-border.js";
import { ExtensionEditorComponent } from "./components/extension-editor.js";
import { ExtensionInputComponent } from "./components/extension-input.js";
import { ExtensionSelectorComponent } from "./components/extension-selector.js";
import { FooterComponent } from "./components/footer.js";
import { keyHint, keyText, rawKeyHint } from "./components/keybinding-hints.js";
import { LoginDialogComponent } from "./components/login-dialog.js";
import { ModelSelectorComponent } from "./components/model-selector.js";
import { OAuthSelectorComponent } from "./components/oauth-selector.js";
import { ScopedModelsSelectorComponent } from "./components/scoped-models-selector.js";
import { SessionSelectorComponent } from "./components/session-selector.js";
import { SettingsSelectorComponent } from "./components/settings-selector.js";
import { SkillInvocationMessageComponent } from "./components/skill-invocation-message.js";
import { TasksPanelComponent } from "./components/tasks-panel.js";
import { ToolExecutionComponent } from "./components/tool-execution.js";
import { TreeSelectorComponent } from "./components/tree-selector.js";
import { UserMessageComponent } from "./components/user-message.js";
import { UserMessageSelectorComponent } from "./components/user-message-selector.js";
import {
	getAvailableThemes,
	getAvailableThemesWithPaths,
	getEditorTheme,
	getMarkdownTheme,
	getThemeByName,
	initTheme,
	onThemeChange,
	setRegisteredThemes,
	setTheme,
	setThemeInstance,
	Theme,
	type ThemeColor,
	theme,
} from "./theme/theme.js";

/** Interface for components that can be expanded/collapsed */
interface Expandable {
	setExpanded(expanded: boolean): void;
}

function isExpandable(obj: unknown): obj is Expandable {
	return typeof obj === "object" && obj !== null && "setExpanded" in obj && typeof obj.setExpanded === "function";
}

type CompactionQueuedMessage = {
	text: string;
	mode: "steer" | "followUp";
};

/**
 * Options for InteractiveMode initialization.
 */
export interface InteractiveModeOptions {
	/** Providers that were migrated to auth.json (shows warning) */
	migratedProviders?: string[];
	/** Warning message if session model couldn't be restored */
	modelFallbackMessage?: string;
	/** Initial message to send on startup (can include @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
	/** Additional messages to send after the initial message */
	initialMessages?: string[];
	/** Force verbose startup (overrides quietStartup setting) */
	verbose?: boolean;
}

type InlineStatusOwner = "agent" | "autoCompaction" | "autoRetry" | "branchSummary" | "dream" | "compaction";
type InlineStatusHandle = {
	stop(): void;
	setText(text: string): void;
};

export class InteractiveMode {
	private session: AgentSession;
	private ui: TUI;
	private committedChatContainer: Container;
	private chatContainer: Container;
	private pendingMessagesContainer: Container;
	private statusContainer: Container;
	private tasksPanel: TasksPanelComponent;
	private defaultEditor: CustomEditor;
	private editor: EditorComponent;
	private autocompleteProvider: CombinedAutocompleteProvider | undefined;
	private fdPath: string | undefined;
	private editorContainer: Container;
	private footer: FooterComponent;
	private footerDataProvider: FooterDataProvider;
	// Stored so the same manager can be injected into custom editors, selectors, and extension UI.
	private keybindings: KeybindingsManager;
	private version: string;
	private isInitialized = false;
	private onInputCallback?: (text: string) => void;
	private pendingWorkingMessage: string | undefined = undefined;
	private readonly defaultWorkingMessage = "Working...";
	private readonly workingFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
	private workingFrame = 0;
	private workingInterval: ReturnType<typeof setInterval> | undefined = undefined;
	private inlineStatusOwner: InlineStatusOwner | undefined = undefined;
	private inlineStatusSpinner: (spinner: string) => string = (spinner) => theme.fg("accent", spinner);
	private warnedMissingInlineStatus = false;
	private isAgentWorking = false;
	private currentWorkingMessage = this.defaultWorkingMessage;

	private lastSigintTime = 0;
	private lastEscapeTime = 0;

	// Status line tracking (for mutating immediately-sequential status updates)
	private lastStatusSpacer: Spacer | undefined = undefined;
	private lastStatusText: Text | undefined = undefined;

	// Streaming message tracking
	private streamingComponent: AssistantMessageComponent | undefined = undefined;
	private streamingMessage: AssistantMessage | undefined = undefined;

	// Tool execution tracking: toolCallId -> component
	private pendingTools = new Map<string, ToolExecutionComponent>();

	// Deferred commit: set to true when components finalize, commit runs after next render
	private commitNeeded = false;

	// Tool output expansion state
	private toolOutputExpanded = false;

	// Thinking block visibility state
	private hideThinkingBlock = false;

	// Agent subscription unsubscribe function
	private unsubscribe?: () => void;

	// Track if editor is in bash mode (text starts with !)
	private isBashMode = false;

	// Track current bash execution component
	private bashComponent: BashExecutionComponent | undefined = undefined;

	// Track pending bash components (shown in pending area, moved to chat on submit)
	private pendingBashComponents: BashExecutionComponent[] = [];

	// Auto-compaction state
	private autoCompactionLoader: InlineStatusHandle | undefined = undefined;
	private autoCompactionEscapeHandler?: () => void;

	// Auto-retry state
	private retryLoader: InlineStatusHandle | undefined = undefined;
	private retryEscapeHandler?: () => void;

	// Messages queued while compaction is running
	private compactionQueuedMessages: CompactionQueuedMessage[] = [];
	private compactionFlushPromise: Promise<void> | undefined;
	private compactionInputSequence = 0;
	private compactionRestoreQueue: Array<{ text: string; sequence: number }> = [];
	private compactionRestoreScheduled = false;
	private compactionRestoreGeneration = 0;

	// Shutdown state
	private shutdownRequested = false;

	// Extension UI state
	private extensionSelector: ExtensionSelectorComponent | undefined = undefined;
	private extensionInput: ExtensionInputComponent | undefined = undefined;
	private extensionEditor: ExtensionEditorComponent | undefined = undefined;
	private extensionAsk: AskWizardComponent | undefined = undefined;
	private extensionDialogQueue: Promise<void> = Promise.resolve();
	private extensionTerminalInputUnsubscribers = new Set<() => void>();

	// Extension widgets (components rendered above/below the editor)
	private extensionWidgetsAbove = new Map<string, Component & { dispose?(): void }>();
	private extensionWidgetsBelow = new Map<string, Component & { dispose?(): void }>();
	private widgetContainerAbove!: Container;
	private widgetContainerBelow!: Container;

	// Custom footer from extension (undefined = use built-in footer)
	private customFooter: (Component & { dispose?(): void }) | undefined = undefined;

	// Header container that holds the built-in or custom header
	private headerContainer: Container;

	// Built-in header (logo + keybinding hints)
	private builtInHeader: Component | undefined = undefined;

	// Custom header from extension (undefined = use built-in header)
	private customHeader: (Component & { dispose?(): void }) | undefined = undefined;

	// Buddy companion
	private buddyController: BuddyController;
	private buddyComponent: BuddyComponent | null = null;

	// Tab title auto-generation
	private tabTitleGenerator: TabTitleGenerator | undefined = undefined;

	// Convenience accessors
	private get agent() {
		return this.session.agent;
	}
	private get sessionManager() {
		return this.session.sessionManager;
	}
	private get settingsManager() {
		return this.session.settingsManager;
	}

	constructor(
		session: AgentSession,
		private options: InteractiveModeOptions = {},
	) {
		this.session = session;
		this.version = VERSION;
		this.buddyController = new BuddyController(new BuddyManager(), {
			onSpeech: (text) => {
				this.buddyComponent?.showSpeech(text);
			},
			onThinkingStart: () => {
				this.buddyComponent?.showThinking();
			},
			onThinkingEnd: () => {
				this.buddyComponent?.hideThinking();
			},
			onHatch: async (manager) => {
				const model = this.session.model;
				if (!model) throw new Error("No model available. Set a model first.");
				const apiKey = await this.session.modelRegistry.getApiKey(model);
				if (!apiKey) throw new Error("No API key available for the current model.");
				return manager.hatch(model, apiKey, this.session.sessionId);
			},
			onReroll: async (manager) => {
				const model = this.session.model;
				if (!model) throw new Error("No model available. Set a model first.");
				const apiKey = await this.session.modelRegistry.getApiKey(model);
				if (!apiKey) throw new Error("No API key available for the current model.");
				return manager.reroll(model, apiKey, this.session.sessionId);
			},
			onVisibilityChange: (visible) => this.syncBuddyWidget(visible),
		});
		this.ui = new TUI(new ProcessTerminal(), this.settingsManager.getShowHardwareCursor());
		this.headerContainer = new Container();
		this.committedChatContainer = new Container();
		this.chatContainer = new Container();
		this.pendingMessagesContainer = new Container();
		this.statusContainer = new Container();
		this.tasksPanel = new TasksPanelComponent(theme);
		this.widgetContainerAbove = new Container();
		this.widgetContainerBelow = new Container();
		this.keybindings = KeybindingsManager.create();
		setKeybindings(this.keybindings);
		const editorPaddingX = this.settingsManager.getEditorPaddingX();
		const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
		this.defaultEditor = new CustomEditor(this.ui, getEditorTheme(), this.keybindings, {
			paddingX: editorPaddingX,
			autocompleteMaxVisible,
		});
		this.editor = this.defaultEditor;
		this.editorContainer = new Container();
		this.editorContainer.addChild(this.editor as Component);
		this.footerDataProvider = new FooterDataProvider(dailyCostSourcesForSession(session));
		this.footer = new FooterComponent(session, this.footerDataProvider);
		this.footer.setAutoCompactEnabled(session.autoCompactionEnabled);

		// Load hide thinking block setting
		this.hideThinkingBlock = this.settingsManager.getHideThinkingBlock();

		// Register themes from resource loader and initialize
		setRegisteredThemes(this.session.resourceLoader.getThemes().themes);
		initTheme(this.settingsManager.getTheme(), true);
	}

	private getAutocompleteSourceTag(sourceInfo?: SourceInfo): string | undefined {
		if (!sourceInfo) {
			return undefined;
		}

		const scopePrefix = sourceInfo.scope === "user" ? "u" : sourceInfo.scope === "project" ? "p" : "t";
		const source = sourceInfo.source.trim();

		if (source === "auto" || source === "local" || source === "cli") {
			return scopePrefix;
		}

		if (source.startsWith("npm:")) {
			return `${scopePrefix}:${source}`;
		}

		const gitSource = parseGitUrl(source);
		if (gitSource) {
			const ref = gitSource.ref ? `@${gitSource.ref}` : "";
			return `${scopePrefix}:git:${gitSource.host}/${gitSource.path}${ref}`;
		}

		return scopePrefix;
	}

	private prefixAutocompleteDescription(description: string | undefined, sourceInfo?: SourceInfo): string | undefined {
		const sourceTag = this.getAutocompleteSourceTag(sourceInfo);
		if (!sourceTag) {
			return description;
		}
		return description ? `[${sourceTag}] ${description}` : `[${sourceTag}]`;
	}

	private getBuiltInCommandConflictDiagnostics(extensionRunner: ExtensionRunner | undefined): ResourceDiagnostic[] {
		if (!extensionRunner) {
			return [];
		}

		const builtinNames = new Set(BUILTIN_SLASH_COMMANDS.map((command) => command.name));
		return extensionRunner
			.getRegisteredCommands()
			.filter((command) => builtinNames.has(command.name))
			.map((command) => ({
				type: "warning" as const,
				message:
					command.invocationName === command.name
						? `Extension command '/${command.name}' conflicts with built-in interactive command. Skipping in autocomplete.`
						: `Extension command '/${command.name}' conflicts with built-in interactive command. Available as '/${command.invocationName}'.`,
				path: command.sourceInfo.path,
			}));
	}

	private setupAutocomplete(fdPath: string | undefined): void {
		// Define commands for autocomplete
		const slashCommands: SlashCommand[] = BUILTIN_SLASH_COMMANDS.map((command) => ({
			name: command.name,
			description: command.description,
		}));

		const modelCommand = slashCommands.find((command) => command.name === "model");
		if (modelCommand) {
			modelCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
				// Get available models (scoped or from registry)
				const models =
					this.session.scopedModels.length > 0
						? this.session.scopedModels.map((s) => s.model)
						: this.session.modelRegistry.getAvailable();

				if (models.length === 0) return null;

				// Create items with provider/id format
				const items = models.map((m) => ({
					id: m.id,
					provider: m.provider,
					label: `${m.provider}/${m.id}`,
				}));

				// Fuzzy filter by model ID + provider (allows "opus anthropic" to match)
				const filtered = fuzzyFilter(items, prefix, (item) => `${item.id} ${item.provider}`);

				if (filtered.length === 0) return null;

				return filtered.map((item) => ({
					value: item.label,
					label: item.id,
					description: item.provider,
				}));
			};
		}

		const dreamCommand = slashCommands.find((command) => command.name === "dream");
		if (dreamCommand) {
			dreamCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
				const subcommands = [
					{ value: "backup", label: "backup", description: "Show or set the backup archive path" },
				];
				const filtered = prefix ? subcommands.filter((s) => s.value.startsWith(prefix.toLowerCase())) : subcommands;
				return filtered.length > 0 ? filtered : null;
			};
		}

		const buddyCommand = slashCommands.find((command) => command.name === "buddy");
		if (buddyCommand) {
			buddyCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
				const subcommands = [
					{ value: "model", label: "model", description: "Show or set the Ollama model for reactions" },
					{ value: "pet", label: "pet", description: "Show your buddy some love" },
					{ value: "reroll", label: "reroll", description: "Re-roll for a new buddy" },
					{ value: "off", label: "off", description: "Hide your buddy" },
					{ value: "stats", label: "stats", description: "View buddy profile" },
				];
				const filtered = prefix ? subcommands.filter((s) => s.value.startsWith(prefix.toLowerCase())) : subcommands;
				return filtered.length > 0 ? filtered : null;
			};
		}

		// Convert prompt templates to SlashCommand format for autocomplete
		const templateCommands: SlashCommand[] = this.session.promptTemplates.map((cmd) => ({
			name: cmd.name,
			description: this.prefixAutocompleteDescription(cmd.description, cmd.sourceInfo),
		}));

		// Convert extension commands to SlashCommand format
		const builtinCommandNames = new Set(slashCommands.map((c) => c.name));
		const extensionCommands: SlashCommand[] = (
			this.session.extensionRunner?.getRegisteredCommands().filter((cmd) => !builtinCommandNames.has(cmd.name)) ?? []
		).map((cmd) => ({
			name: cmd.invocationName,
			description: this.prefixAutocompleteDescription(cmd.description, cmd.sourceInfo),
			getArgumentCompletions: cmd.getArgumentCompletions,
		}));

		// Build skill commands from session.skills (if enabled)
		const skillCommandList: SlashCommand[] = this.settingsManager.getEnableSkillCommands()
			? buildSkillSlashCommands(this.session.resourceLoader.getSkills().skills, (desc, info) =>
					this.prefixAutocompleteDescription(desc, info),
				)
			: [];

		// Setup autocomplete
		this.autocompleteProvider = new CombinedAutocompleteProvider(
			[...slashCommands, ...templateCommands, ...extensionCommands, ...skillCommandList],
			process.cwd(),
			fdPath,
		);
		this.defaultEditor.setAutocompleteProvider(this.autocompleteProvider);
		if (this.editor !== this.defaultEditor) {
			this.editor.setAutocompleteProvider?.(this.autocompleteProvider);
		}
	}

	async init(): Promise<void> {
		if (this.isInitialized) return;

		// Ensure fd and rg are available (downloads if missing, adds to PATH via getBinDir)
		// Both are needed: fd for autocomplete, rg for grep tool and bash commands
		const [fdPath] = await Promise.all([ensureTool("fd"), ensureTool("rg")]);
		this.fdPath = fdPath;

		// Add header container as first child
		this.ui.addChild(this.headerContainer);

		// Add header with keybindings from config (unless silenced)
		if (this.options.verbose || !this.settingsManager.getQuietStartup()) {
			const logo = theme.bold(theme.fg("accent", APP_NAME)) + theme.fg("dim", ` v${this.version}`);

			// Build startup instructions using keybinding hint helpers
			const hint = (keybinding: AppKeybinding, description: string) => keyHint(keybinding, description);

			const instructions = [
				hint("app.interrupt", "to interrupt"),
				hint("app.clear", "to clear"),
				rawKeyHint(`${keyText("app.clear")} twice`, "to exit"),
				hint("app.exit", "to exit (empty)"),
				hint("app.suspend", "to suspend"),
				keyHint("tui.editor.deleteToLineEnd", "to delete to end"),
				hint("app.thinking.cycle", "to cycle thinking level"),
				...(keyText("app.model.cycleForward") || keyText("app.model.cycleBackward")
					? [
							rawKeyHint(
								`${keyText("app.model.cycleForward")}/${keyText("app.model.cycleBackward")}`,
								"to cycle models",
							),
						]
					: []),
				...(keyText("app.model.select") ? [hint("app.model.select", "to select model")] : []),
				hint("app.tools.expand", "to expand tools"),
				hint("app.thinking.toggle", "to expand thinking"),
				hint("app.editor.external", "for external editor"),
				rawKeyHint("/", "for commands"),
				rawKeyHint("!", "to run bash"),
				rawKeyHint("!!", "to run bash (no context)"),
				hint("app.message.followUp", "to queue follow-up"),
				hint("app.message.dequeue", "to edit all queued messages"),
				hint("app.clipboard.pasteImage", "to paste image"),
				rawKeyHint("drop files", "to attach"),
			].join("\n");
			const onboarding = theme.fg(
				"dim",
				`${APP_NAME} can explain its own features and look up its docs. Ask it how to use or extend ${APP_NAME}.`,
			);
			this.builtInHeader = new Text(`${logo}\n${instructions}\n\n${onboarding}`, 1, 0);

			// Setup UI layout
			this.headerContainer.addChild(new Spacer(1));
			this.headerContainer.addChild(this.builtInHeader);
			this.headerContainer.addChild(new Spacer(1));
		} else {
			// Minimal header when silenced
			this.builtInHeader = new Text("", 0, 0);
			this.headerContainer.addChild(this.builtInHeader);
		}

		this.ui.addChild(this.committedChatContainer);
		this.ui.addChild(this.chatContainer);
		this.ui.addChild(this.pendingMessagesContainer);
		this.ui.addChild(this.statusContainer);
		this.ui.addChild(this.tasksPanel);
		this.renderWidgets(); // Initialize with default spacer
		this.ui.addChild(this.widgetContainerAbove);
		this.ui.addChild(this.editorContainer);
		this.ui.addChild(this.widgetContainerBelow);
		this.ui.addChild(this.footer);
		this.ui.setFocus(this.editor);

		// Mark header + committedChatContainer as committed to scrollback.
		// The differential renderer will only manage children after this boundary.
		this.ui.setCommittedChildCount(2);

		// Wire up deferred commit: after each render cycle, commit any finalized
		// components that were painted with their final state. This ensures
		// components are committed to scrollback only AFTER their final content
		// has been rendered to the terminal (not before, which would freeze
		// stale/intermediate content in scrollback).
		this.ui.onPostRender = () => {
			if (this.commitNeeded) {
				this.commitNeeded = false;
				this.tryCommitPrefix();
			}
		};

		this.setupKeyHandlers();
		this.setupEditorSubmitHandler();

		// Start the UI before initializing extensions so session_start handlers can use interactive dialogs
		this.ui.start();
		this.isInitialized = true;

		// Intercept stderr to prevent raw writes from corrupting the TUI.
		// Route intercepted messages to the chat feed as warnings/errors.
		this.activateStderrGuard();

		// Initialize extensions first so resources are shown before messages
		await this.initExtensions();

		// Render initial messages AFTER showing loaded resources.
		// Do NOT call resetChatDisplay() here — initExtensions() already populated
		// chatContainer with Context/Memory/Skills via showLoadedResources().
		// Clearing would erase that content. Just append session messages, commit,
		// and repaint.
		this.renderInitialMessages();
		this.tryCommitPrefix();
		this.ui.recommitAll();

		// Set terminal title
		this.updateTerminalTitle();

		// Initialize tab title auto-generation
		this.initTabTitleGenerator();

		// Subscribe to agent events
		this.subscribeToAgent();

		// Auto-load buddy if one exists (skips visual mount when hidden via /buddy off).
		this.mountExistingBuddyIfVisible();

		// Set up theme file watcher
		onThemeChange(() => {
			this.ui.invalidate();
			this.updateEditorBorderColor();
			// Theme affects committed content — full re-commit to repaint
			this.ui.recommitAll();
		});

		// Set up git branch watcher (uses provider instead of footer)
		this.footerDataProvider.onBranchChange(() => {
			this.ui.requestRender();
		});

		// Initialize available provider count for footer display
		await this.updateAvailableProviderCount();
	}

	/**
	 * Update terminal title with session name and cwd.
	 */
	private updateTerminalTitle(): void {
		const cwdBasename = path.basename(process.cwd());
		const sessionName = this.sessionManager.getSessionName();
		if (sessionName) {
			this.ui.terminal.setTitle(`dreb - ${sessionName} - ${cwdBasename}`);
		} else {
			this.ui.terminal.setTitle(`dreb - ${cwdBasename}`);
		}
	}

	/**
	 * Initialize the tab title auto-generator. Sets up a TabTitleGenerator that
	 * will fire a background LLM call after a threshold of tool calls to produce
	 * a concise, task-descriptive terminal tab title.
	 */
	private initTabTitleGenerator(): void {
		const settings = this.settingsManager.getTabTitleSettings();
		if (settings?.enabled === false) return;

		// Don't auto-title a session that already has a name (e.g. resumed sessions).
		// Auto-titling exists to name unnamed sessions; overwriting a user's/prior name
		// with fresh context would be the cross-session confusion this guards against.
		if (this.sessionManager.getSessionName()) return;

		this.tabTitleGenerator = new TabTitleGenerator(settings, {
			setTitle: (title) => this.ui.terminal.setTitle(title),
			setSessionName: (name) => {
				// Re-check at fire time: a name may have been set between init and firing.
				if (this.sessionManager.getSessionName()) return;
				this.session.setSessionName(name);
			},
			getSessionName: () => this.sessionManager.getSessionName(),
			getMessages: () => this.session.state.messages,
			getModel: () => this.session.model,
			getModelRegistry: () => this.session.modelRegistry,
			getProvider: () => this.session.model?.provider,
			getSingleModelMode: () => this.settingsManager.getSingleModelMode(),
			getSessionId: () => this.session.sessionId,
			getAgentModelsOverride: (name) => this.settingsManager.getAgentModelsForAgent(name),
			getBranch: () => this.footerDataProvider.getGitBranch(),
			getRepo: () => path.basename(process.cwd()),
			getCwd: () => process.cwd(),
			onError: (err) => {
				this.showError(`Tab title auto-generation failed: ${err instanceof Error ? err.message : String(err)}`);
			},
		});
	}

	/**
	 * Run the interactive mode. This is the main entry point.
	 * Initializes the UI, shows warnings, processes initial messages, and starts the interactive loop.
	 */
	async run(): Promise<void> {
		await this.init();

		// Start version check asynchronously
		this.checkForNewVersion().then((newVersion) => {
			if (newVersion) {
				this.showNewVersionNotification(newVersion);
			}
		});

		// Start package update check asynchronously
		this.checkForPackageUpdates().then((updates) => {
			if (updates.length > 0) {
				this.showPackageUpdateNotification(updates);
			}
		});

		// Check tmux keyboard setup asynchronously
		this.checkTmuxKeyboardSetup().then((warning) => {
			if (warning) {
				this.showWarning(warning);
			}
		});

		// Warn if running as root
		if (process.getuid?.() === 0) {
			this.showWarning(
				"Running as root (UID 0). The agent has unrestricted system access — all commands execute with full root privileges.",
			);
		}

		// Show startup warnings
		const { migratedProviders, modelFallbackMessage, initialMessage, initialImages, initialMessages } = this.options;

		if (migratedProviders && migratedProviders.length > 0) {
			this.showWarning(`Migrated credentials to auth.json: ${migratedProviders.join(", ")}`);
		}

		const modelsJsonError = this.session.modelRegistry.getError();
		if (modelsJsonError) {
			this.showError(`models.json error: ${modelsJsonError}`);
		}

		if (modelFallbackMessage) {
			this.showWarning(modelFallbackMessage);
		}

		// Process initial messages
		if (initialMessage) {
			try {
				await this.session.prompt(initialMessage, { images: initialImages });
			} catch (error: unknown) {
				const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
				this.showError(errorMessage);
			}
		}

		if (initialMessages) {
			for (const message of initialMessages) {
				try {
					await this.session.prompt(message);
				} catch (error: unknown) {
					const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
					this.showError(errorMessage);
				}
			}
		}

		// Main interactive loop
		while (true) {
			const userInput = await this.getUserInput();
			try {
				await this.session.prompt(userInput);
			} catch (error: unknown) {
				const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
				this.showError(errorMessage);
			}
		}
	}

	/**
	 * Check npm registry for a newer version.
	 */
	private async checkForNewVersion(): Promise<string | undefined> {
		// Not published to npm yet
		return undefined;
	}

	private async checkForPackageUpdates(): Promise<string[]> {
		if (process.env.DREB_OFFLINE) {
			return [];
		}

		try {
			const packageManager = new DefaultPackageManager({
				cwd: process.cwd(),
				agentDir: getAgentDir(),
				settingsManager: this.settingsManager,
			});
			const updates = await packageManager.checkForAvailableUpdates();
			return updates.map((update) => update.displayName);
		} catch {
			/* Update check failed (network, npm unavailable) — suppress badge */
			return [];
		}
	}

	private async checkTmuxKeyboardSetup(): Promise<string | undefined> {
		if (!process.env.TMUX) return undefined;

		const runTmuxShow = (option: string): Promise<string | undefined> => {
			return new Promise((resolve) => {
				const proc = spawn("tmux", ["show", "-gv", option], {
					stdio: ["ignore", "pipe", "ignore"],
				});
				let stdout = "";
				const timer = setTimeout(() => {
					proc.kill();
					resolve(undefined);
				}, 2000);

				proc.stdout?.on("data", (data) => {
					stdout += data.toString();
				});
				proc.on("error", () => {
					clearTimeout(timer);
					resolve(undefined);
				});
				proc.on("close", (code) => {
					clearTimeout(timer);
					resolve(code === 0 ? stdout.trim() : undefined);
				});
			});
		};

		const [extendedKeys, extendedKeysFormat] = await Promise.all([
			runTmuxShow("extended-keys"),
			runTmuxShow("extended-keys-format"),
		]);

		// If we couldn't query tmux (timeout, sandbox, etc.), don't warn
		if (extendedKeys === undefined) return undefined;

		if (extendedKeys !== "on" && extendedKeys !== "always") {
			return "tmux extended-keys is off. Modified Enter keys may not work. Add `set -g extended-keys on` to ~/.tmux.conf and restart tmux.";
		}

		if (extendedKeysFormat === "xterm") {
			return `tmux extended-keys-format is xterm. ${APP_NAME} works best with csi-u. Add \`set -g extended-keys-format csi-u\` to ~/.tmux.conf and restart tmux.`;
		}

		return undefined;
	}

	private getMarkdownThemeWithSettings(): MarkdownTheme {
		return {
			...getMarkdownTheme(),
			codeBlockIndent: this.settingsManager.getCodeBlockIndent(),
		};
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	private formatDisplayPath(p: string): string {
		const home = os.homedir();
		let result = p;

		// Replace home directory with ~
		if (result.startsWith(home)) {
			result = `~${result.slice(home.length)}`;
		}

		return result;
	}

	/**
	 * Get a short path relative to the package root for display.
	 */
	private getShortPath(fullPath: string, sourceInfo?: SourceInfo): string {
		const source = sourceInfo?.source ?? "";
		const npmMatch = fullPath.match(/node_modules\/(@?[^/]+(?:\/[^/]+)?)\/(.*)/);
		if (npmMatch && source.startsWith("npm:")) {
			return npmMatch[2];
		}

		const gitMatch = fullPath.match(/git\/[^/]+\/[^/]+\/(.*)/);
		if (gitMatch && source.startsWith("git:")) {
			return gitMatch[1];
		}

		return this.formatDisplayPath(fullPath);
	}

	private getDisplaySourceInfo(sourceInfo?: SourceInfo): {
		label: string;
		scopeLabel?: string;
		color: "accent" | "muted";
	} {
		const source = sourceInfo?.source ?? "local";
		const scope = sourceInfo?.scope ?? "project";
		if (source === "local") {
			if (scope === "user") {
				return { label: "user", color: "muted" };
			}
			if (scope === "project") {
				return { label: "project", color: "muted" };
			}
			if (scope === "temporary") {
				return { label: "path", scopeLabel: "temp", color: "muted" };
			}
			return { label: "path", color: "muted" };
		}

		if (source === "cli") {
			return { label: "path", scopeLabel: scope === "temporary" ? "temp" : undefined, color: "muted" };
		}

		const scopeLabel =
			scope === "user" ? "user" : scope === "project" ? "project" : scope === "temporary" ? "temp" : undefined;
		return { label: source, scopeLabel, color: "accent" };
	}

	private getScopeGroup(sourceInfo?: SourceInfo): "user" | "project" | "path" {
		const source = sourceInfo?.source ?? "local";
		const scope = sourceInfo?.scope ?? "project";
		if (source === "cli" || scope === "temporary") return "path";
		if (scope === "user") return "user";
		if (scope === "project") return "project";
		return "path";
	}

	private isPackageSource(sourceInfo?: SourceInfo): boolean {
		const source = sourceInfo?.source ?? "";
		return source.startsWith("npm:") || source.startsWith("git:");
	}

	private buildScopeGroups(items: Array<{ path: string; sourceInfo?: SourceInfo }>): Array<{
		scope: "user" | "project" | "path";
		paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
		packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
	}> {
		const groups: Record<
			"user" | "project" | "path",
			{
				scope: "user" | "project" | "path";
				paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
				packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
			}
		> = {
			user: { scope: "user", paths: [], packages: new Map() },
			project: { scope: "project", paths: [], packages: new Map() },
			path: { scope: "path", paths: [], packages: new Map() },
		};

		for (const item of items) {
			const groupKey = this.getScopeGroup(item.sourceInfo);
			const group = groups[groupKey];
			const source = item.sourceInfo?.source ?? "local";

			if (this.isPackageSource(item.sourceInfo)) {
				const list = group.packages.get(source) ?? [];
				list.push(item);
				group.packages.set(source, list);
			} else {
				group.paths.push(item);
			}
		}

		return [groups.project, groups.user, groups.path].filter(
			(group) => group.paths.length > 0 || group.packages.size > 0,
		);
	}

	private formatScopeGroups(
		groups: Array<{
			scope: "user" | "project" | "path";
			paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
			packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
		}>,
		options: {
			formatPath: (item: { path: string; sourceInfo?: SourceInfo }) => string;
			formatPackagePath: (item: { path: string; sourceInfo?: SourceInfo }, source: string) => string;
		},
	): string {
		const lines: string[] = [];

		for (const group of groups) {
			lines.push(`  ${theme.fg("accent", group.scope)}`);

			const sortedPaths = [...group.paths].sort((a, b) => a.path.localeCompare(b.path));
			for (const item of sortedPaths) {
				lines.push(theme.fg("dim", `    ${options.formatPath(item)}`));
			}

			const sortedPackages = Array.from(group.packages.entries()).sort(([a], [b]) => a.localeCompare(b));
			for (const [source, items] of sortedPackages) {
				lines.push(`    ${theme.fg("mdLink", source)}`);
				const sortedPackagePaths = [...items].sort((a, b) => a.path.localeCompare(b.path));
				for (const item of sortedPackagePaths) {
					lines.push(theme.fg("dim", `      ${options.formatPackagePath(item, source)}`));
				}
			}
		}

		return lines.join("\n");
	}

	private findSourceInfoForPath(p: string, sourceInfos: Map<string, SourceInfo>): SourceInfo | undefined {
		const exact = sourceInfos.get(p);
		if (exact) return exact;

		let current = p;
		while (current.includes("/")) {
			current = current.substring(0, current.lastIndexOf("/"));
			const parent = sourceInfos.get(current);
			if (parent) return parent;
		}

		return undefined;
	}

	private formatPathWithSource(p: string, sourceInfo?: SourceInfo): string {
		if (sourceInfo) {
			const shortPath = this.getShortPath(p, sourceInfo);
			const { label, scopeLabel } = this.getDisplaySourceInfo(sourceInfo);
			const labelText = scopeLabel ? `${label} (${scopeLabel})` : label;
			return `${labelText} ${shortPath}`;
		}
		return this.formatDisplayPath(p);
	}

	private formatDiagnostics(diagnostics: readonly ResourceDiagnostic[], sourceInfos: Map<string, SourceInfo>): string {
		const lines: string[] = [];

		// Group collision diagnostics by name
		const collisions = new Map<string, ResourceDiagnostic[]>();
		const otherDiagnostics: ResourceDiagnostic[] = [];

		for (const d of diagnostics) {
			if (d.type === "collision" && d.collision) {
				const list = collisions.get(d.collision.name) ?? [];
				list.push(d);
				collisions.set(d.collision.name, list);
			} else {
				otherDiagnostics.push(d);
			}
		}

		// Format collision diagnostics grouped by name
		for (const [name, collisionList] of collisions) {
			const first = collisionList[0]?.collision;
			if (!first) continue;
			lines.push(theme.fg("warning", `  "${name}" collision:`));
			lines.push(
				theme.fg(
					"dim",
					`    ${theme.fg("success", "✓")} ${this.formatPathWithSource(first.winnerPath, this.findSourceInfoForPath(first.winnerPath, sourceInfos))}`,
				),
			);
			for (const d of collisionList) {
				if (d.collision) {
					lines.push(
						theme.fg(
							"dim",
							`    ${theme.fg("warning", "✗")} ${this.formatPathWithSource(d.collision.loserPath, this.findSourceInfoForPath(d.collision.loserPath, sourceInfos))} (skipped)`,
						),
					);
				}
			}
		}

		for (const d of otherDiagnostics) {
			if (d.path) {
				const formattedPath = this.formatPathWithSource(d.path, this.findSourceInfoForPath(d.path, sourceInfos));
				lines.push(theme.fg(d.type === "error" ? "error" : "warning", `  ${formattedPath}`));
				lines.push(theme.fg(d.type === "error" ? "error" : "warning", `    ${d.message}`));
			} else {
				lines.push(theme.fg(d.type === "error" ? "error" : "warning", `  ${d.message}`));
			}
		}

		return lines.join("\n");
	}

	private showLoadedResources(options?: {
		extensions?: Array<{ path: string; sourceInfo?: SourceInfo }>;
		force?: boolean;
		showDiagnosticsWhenQuiet?: boolean;
	}): void {
		const showListing = options?.force || this.options.verbose || !this.settingsManager.getQuietStartup();
		const showDiagnostics = showListing || options?.showDiagnosticsWhenQuiet === true;
		if (!showListing && !showDiagnostics) {
			return;
		}

		const sectionHeader = (name: string, color: ThemeColor = "mdHeading") => theme.fg(color, `[${name}]`);

		const skillsResult = this.session.resourceLoader.getSkills();
		const promptsResult = this.session.resourceLoader.getPrompts();
		const themesResult = this.session.resourceLoader.getThemes();
		const extensions =
			options?.extensions ??
			this.session.resourceLoader.getExtensions().extensions.map((extension) => ({
				path: extension.path,
				sourceInfo: extension.sourceInfo,
			}));
		const sourceInfos = new Map<string, SourceInfo>();
		for (const extension of extensions) {
			if (extension.sourceInfo) {
				sourceInfos.set(extension.path, extension.sourceInfo);
			}
		}
		for (const skill of skillsResult.skills) {
			if (skill.sourceInfo) {
				sourceInfos.set(skill.filePath, skill.sourceInfo);
			}
		}
		for (const prompt of promptsResult.prompts) {
			if (prompt.sourceInfo) {
				sourceInfos.set(prompt.filePath, prompt.sourceInfo);
			}
		}
		for (const loadedTheme of themesResult.themes) {
			if (loadedTheme.sourcePath && loadedTheme.sourceInfo) {
				sourceInfos.set(loadedTheme.sourcePath, loadedTheme.sourceInfo);
			}
		}

		if (showListing) {
			const contextFiles = this.session.resourceLoader.getAgentsFiles().agentsFiles;
			if (contextFiles.length > 0) {
				this.chatContainer.addChild(new Spacer(1));
				const contextList = contextFiles
					.map((f) => theme.fg("dim", `  ${this.formatDisplayPath(f.path)}`))
					.join("\n");
				this.chatContainer.addChild(new Text(`${sectionHeader("Context")}\n${contextList}`, 0, 0, undefined, true));
				this.chatContainer.addChild(new Spacer(1));
			}

			const memoryIndexes = this.session.resourceLoader.getMemoryIndexes();
			const allMemorySources = [...memoryIndexes.global, ...memoryIndexes.project];
			if (allMemorySources.length > 0) {
				this.chatContainer.addChild(new Spacer(1));
				const memoryList = allMemorySources
					.map((m) => {
						const label = m.source === "claude" ? " (claude)" : "";
						return theme.fg("dim", `  ${this.formatDisplayPath(m.dir)}/MEMORY.md${label}`);
					})
					.join("\n");
				this.chatContainer.addChild(new Text(`${sectionHeader("Memory")}\n${memoryList}`, 0, 0, undefined, true));
				this.chatContainer.addChild(new Spacer(1));
			}

			const skills = skillsResult.skills;
			if (skills.length > 0) {
				const groups = this.buildScopeGroups(
					skills.map((skill) => ({ path: skill.filePath, sourceInfo: skill.sourceInfo })),
				);
				const skillList = this.formatScopeGroups(groups, {
					formatPath: (item) => this.formatDisplayPath(item.path),
					formatPackagePath: (item) => this.getShortPath(item.path, item.sourceInfo),
				});
				this.chatContainer.addChild(new Text(`${sectionHeader("Skills")}\n${skillList}`, 0, 0, undefined, true));
				this.chatContainer.addChild(new Spacer(1));
			}

			const templates = this.session.promptTemplates;
			if (templates.length > 0) {
				const groups = this.buildScopeGroups(
					templates.map((template) => ({ path: template.filePath, sourceInfo: template.sourceInfo })),
				);
				const templateByPath = new Map(templates.map((t) => [t.filePath, t]));
				const templateList = this.formatScopeGroups(groups, {
					formatPath: (item) => {
						const template = templateByPath.get(item.path);
						return template ? `/${template.name}` : this.formatDisplayPath(item.path);
					},
					formatPackagePath: (item) => {
						const template = templateByPath.get(item.path);
						return template ? `/${template.name}` : this.formatDisplayPath(item.path);
					},
				});
				this.chatContainer.addChild(
					new Text(`${sectionHeader("Prompts")}\n${templateList}`, 0, 0, undefined, true),
				);
				this.chatContainer.addChild(new Spacer(1));
			}

			if (extensions.length > 0) {
				const groups = this.buildScopeGroups(extensions);
				const extList = this.formatScopeGroups(groups, {
					formatPath: (item) => this.formatDisplayPath(item.path),
					formatPackagePath: (item) => this.getShortPath(item.path, item.sourceInfo),
				});
				this.chatContainer.addChild(
					new Text(`${sectionHeader("Extensions", "mdHeading")}\n${extList}`, 0, 0, undefined, true),
				);
				this.chatContainer.addChild(new Spacer(1));
			}

			// Show loaded themes (excluding built-in)
			const loadedThemes = themesResult.themes;
			const customThemes = loadedThemes.filter((t) => t.sourcePath);
			if (customThemes.length > 0) {
				const groups = this.buildScopeGroups(
					customThemes.map((loadedTheme) => ({
						path: loadedTheme.sourcePath!,
						sourceInfo: loadedTheme.sourceInfo,
					})),
				);
				const themeList = this.formatScopeGroups(groups, {
					formatPath: (item) => this.formatDisplayPath(item.path),
					formatPackagePath: (item) => this.getShortPath(item.path, item.sourceInfo),
				});
				this.chatContainer.addChild(new Text(`${sectionHeader("Themes")}\n${themeList}`, 0, 0, undefined, true));
				this.chatContainer.addChild(new Spacer(1));
			}
		}

		if (showDiagnostics) {
			const skillDiagnostics = skillsResult.diagnostics;
			if (skillDiagnostics.length > 0) {
				const warningLines = this.formatDiagnostics(skillDiagnostics, sourceInfos);
				this.chatContainer.addChild(
					new Text(`${theme.fg("warning", "[Skill conflicts]")}\n${warningLines}`, 0, 0, undefined, true),
				);
				this.chatContainer.addChild(new Spacer(1));
			}

			const promptDiagnostics = promptsResult.diagnostics;
			if (promptDiagnostics.length > 0) {
				const warningLines = this.formatDiagnostics(promptDiagnostics, sourceInfos);
				this.chatContainer.addChild(
					new Text(`${theme.fg("warning", "[Prompt conflicts]")}\n${warningLines}`, 0, 0, undefined, true),
				);
				this.chatContainer.addChild(new Spacer(1));
			}

			const extensionDiagnostics: ResourceDiagnostic[] = [];
			const extensionErrors = this.session.resourceLoader.getExtensions().errors;
			if (extensionErrors.length > 0) {
				for (const error of extensionErrors) {
					extensionDiagnostics.push({ type: "error", message: error.error, path: error.path });
				}
			}

			const commandDiagnostics = this.session.extensionRunner?.getCommandDiagnostics() ?? [];
			extensionDiagnostics.push(...commandDiagnostics);
			extensionDiagnostics.push(...this.getBuiltInCommandConflictDiagnostics(this.session.extensionRunner));

			const shortcutDiagnostics = this.session.extensionRunner?.getShortcutDiagnostics() ?? [];
			extensionDiagnostics.push(...shortcutDiagnostics);

			if (extensionDiagnostics.length > 0) {
				const warningLines = this.formatDiagnostics(extensionDiagnostics, sourceInfos);
				this.chatContainer.addChild(
					new Text(`${theme.fg("warning", "[Extension issues]")}\n${warningLines}`, 0, 0, undefined, true),
				);
				this.chatContainer.addChild(new Spacer(1));
			}

			const themeDiagnostics = themesResult.diagnostics;
			if (themeDiagnostics.length > 0) {
				const warningLines = this.formatDiagnostics(themeDiagnostics, sourceInfos);
				this.chatContainer.addChild(
					new Text(`${theme.fg("warning", "[Theme conflicts]")}\n${warningLines}`, 0, 0, undefined, true),
				);
				this.chatContainer.addChild(new Spacer(1));
			}
		}
	}

	/**
	 * Initialize the extension system with TUI-based UI context.
	 */
	private async initExtensions(): Promise<void> {
		const uiContext = this.createExtensionUIContext();
		await this.session.bindExtensions({
			uiContext,
			commandContextActions: {
				waitForIdle: () => this.session.agent.waitForIdle(),
				newSession: async (options) => {
					this.stopAllInlineStatus();
					this.statusContainer.clear();

					// Delegate to AgentSession (handles setup + agent state sync)
					const success = await this.session.newSession(options);
					if (!success) {
						return { cancelled: true };
					}

					// Clear UI state
					this.editor.setGhostText?.(null);
					this.pendingMessagesContainer.clear();
					this.compactionQueuedMessages = [];
					this.streamingComponent = undefined;
					this.streamingMessage = undefined;
					this.pendingTools.clear();

					// Re-render from new session state
					this.resetChatDisplay();

					return { cancelled: false };
				},
				fork: async (entryId) => {
					const result = await this.session.fork(entryId);
					if (result.cancelled) {
						return { cancelled: true };
					}

					this.resetChatDisplay();
					this.editor.setText(result.selectedText);
					this.showStatus("Forked to new session");

					return { cancelled: false };
				},
				navigateTree: async (targetId, options) => {
					const result = await this.session.navigateTree(targetId, {
						summarize: options?.summarize,
						customInstructions: options?.customInstructions,
						replaceInstructions: options?.replaceInstructions,
						label: options?.label,
					});
					if (result.cancelled) {
						return { cancelled: true };
					}

					this.resetChatDisplay();
					if (result.editorText && !this.editor.getText().trim()) {
						this.editor.setText(result.editorText);
					}
					this.showStatus("Navigated to selected point");

					return { cancelled: false };
				},
				switchSession: async (sessionPath) => {
					await this.handleResumeSession(sessionPath);
					return { cancelled: false };
				},
				reload: async () => {
					await this.handleReloadCommand();
				},
			},
			shutdownHandler: () => {
				this.shutdownRequested = true;
				if (!this.session.isStreaming) {
					void this.shutdown();
				}
			},
			onError: (error) => {
				this.showExtensionError(error.extensionPath, error.error, error.stack);
			},
		});

		setRegisteredThemes(this.session.resourceLoader.getThemes().themes);
		this.setupAutocomplete(this.fdPath);

		const extensionRunner = this.session.extensionRunner;
		if (!extensionRunner) {
			this.showLoadedResources({ extensions: [], force: false });
			return;
		}

		this.setupExtensionShortcuts(extensionRunner);
		this.showLoadedResources({ force: false });
	}

	/**
	 * Get a registered tool definition by name (for custom rendering).
	 */
	private getRegisteredToolDefinition(toolName: string) {
		return this.session.getToolDefinition(toolName);
	}

	/**
	 * Set up keyboard shortcuts registered by extensions.
	 */
	private setupExtensionShortcuts(extensionRunner: ExtensionRunner): void {
		const shortcuts = extensionRunner.getShortcuts(this.keybindings.getEffectiveConfig());
		if (shortcuts.size === 0) return;

		// Create a context for shortcut handlers
		const createContext = (): ExtensionContext => ({
			ui: this.createExtensionUIContext(),
			hasUI: true,
			cwd: process.cwd(),
			sessionManager: this.sessionManager,
			modelRegistry: this.session.modelRegistry,
			model: this.session.model,
			isIdle: () => !this.session.isStreaming,
			abort: () => this.session.abort(),
			hasPendingMessages: () => this.session.pendingMessageCount > 0,
			shutdown: () => {
				this.shutdownRequested = true;
			},
			getContextUsage: () => this.session.getContextUsage(),
			compact: (options) => {
				void (async () => {
					try {
						const result = await this.executeCompaction(options?.customInstructions, false);
						if (result) {
							options?.onComplete?.(result);
						}
					} catch (error) {
						const err = error instanceof Error ? error : new Error(String(error));
						options?.onError?.(err);
					}
				})();
			},
			getSystemPrompt: () => this.session.systemPrompt,
		});

		// Set up the extension shortcut handler on the default editor
		this.defaultEditor.onExtensionShortcut = (data: string) => {
			for (const [shortcutStr, shortcut] of shortcuts) {
				// Cast to KeyId - extension shortcuts use the same format
				if (matchesKey(data, shortcutStr as KeyId)) {
					// Run handler async, don't block input
					Promise.resolve(shortcut.handler(createContext())).catch((err) => {
						this.showError(`Shortcut handler error: ${err instanceof Error ? err.message : String(err)}`);
					});
					return true;
				}
			}
			return false;
		};
	}

	/**
	 * Set extension status text in the footer.
	 */
	private setExtensionStatus(key: string, text: string | undefined): void {
		this.footerDataProvider.setExtensionStatus(key, text);
		this.ui.requestRender();
	}

	/**
	 * Set an extension widget (string array or custom component).
	 */
	private setExtensionWidget(
		key: string,
		content: string[] | ((tui: TUI, thm: Theme) => Component & { dispose?(): void }) | undefined,
		options?: ExtensionWidgetOptions,
	): void {
		const placement = options?.placement ?? "aboveEditor";
		const removeExisting = (map: Map<string, Component & { dispose?(): void }>) => {
			const existing = map.get(key);
			if (existing?.dispose) existing.dispose();
			map.delete(key);
		};

		removeExisting(this.extensionWidgetsAbove);
		removeExisting(this.extensionWidgetsBelow);

		if (content === undefined) {
			this.renderWidgets();
			return;
		}

		let component: Component & { dispose?(): void };

		if (Array.isArray(content)) {
			// Wrap string array in a Container with Text components
			const container = new Container();
			for (const line of content.slice(0, InteractiveMode.MAX_WIDGET_LINES)) {
				container.addChild(new Text(line, 1, 0));
			}
			if (content.length > InteractiveMode.MAX_WIDGET_LINES) {
				container.addChild(new Text(theme.fg("muted", "... (widget truncated)"), 1, 0));
			}
			component = container;
		} else {
			// Factory function - create component
			component = content(this.ui, theme);
		}

		const targetMap = placement === "belowEditor" ? this.extensionWidgetsBelow : this.extensionWidgetsAbove;
		targetMap.set(key, component);
		this.renderWidgets();
	}

	private clearExtensionWidgets(): void {
		for (const widget of this.extensionWidgetsAbove.values()) {
			widget.dispose?.();
		}
		for (const widget of this.extensionWidgetsBelow.values()) {
			widget.dispose?.();
		}
		this.extensionWidgetsAbove.clear();
		this.extensionWidgetsBelow.clear();
		this.renderWidgets();
	}

	private resetExtensionUI(): void {
		// Preserve buddy across reload — clearExtensionWidgets would dispose
		// it without nulling buddyComponent, leaving a stale reference
		const buddyState = this.buddyComponent ? this.buddyController.manager.getState() : null;
		this.removeBuddy();

		if (this.extensionSelector) {
			this.hideExtensionSelector();
		}
		if (this.extensionInput) {
			this.hideExtensionInput();
		}
		if (this.extensionEditor) {
			this.hideExtensionEditor();
		}
		if (this.extensionAsk) {
			this.hideExtensionAsk();
		}
		this.ui.hideOverlay();
		this.clearExtensionTerminalInputListeners();
		this.setExtensionFooter(undefined);
		this.setExtensionHeader(undefined);
		this.clearExtensionWidgets();
		this.footerDataProvider.clearExtensionStatuses();
		this.footer.invalidate();
		this.setCustomEditorComponent(undefined);
		this.defaultEditor.onExtensionShortcut = undefined;
		this.updateTerminalTitle();
		if (this.isAgentWorking) {
			this.setWorkingMessage();
		}

		// Re-mount buddy so it survives reload
		if (buddyState) {
			this.mountBuddy(buddyState);
		}
	}

	// Maximum total widget lines to prevent viewport overflow
	private static readonly MAX_WIDGET_LINES = 10;

	/**
	 * Render all extension widgets to the widget container.
	 */
	private renderWidgets(): void {
		if (!this.widgetContainerAbove || !this.widgetContainerBelow) return;
		this.renderWidgetContainer(this.widgetContainerAbove, this.extensionWidgetsAbove, true, true);
		this.renderWidgetContainer(this.widgetContainerBelow, this.extensionWidgetsBelow, false, false);
		this.ui.requestRender();
	}

	private renderWidgetContainer(
		container: Container,
		widgets: Map<string, Component & { dispose?(): void }>,
		spacerWhenEmpty: boolean,
		leadingSpacer: boolean,
	): void {
		container.clear();

		if (widgets.size === 0) {
			if (spacerWhenEmpty) {
				container.addChild(new Spacer(1));
			}
			return;
		}

		if (leadingSpacer) {
			container.addChild(new Spacer(1));
		}
		for (const component of widgets.values()) {
			container.addChild(component);
		}
	}

	/**
	 * Set a custom footer component, or restore the built-in footer.
	 */
	private setExtensionFooter(
		factory:
			| ((tui: TUI, thm: Theme, footerData: ReadonlyFooterDataProvider) => Component & { dispose?(): void })
			| undefined,
	): void {
		// Dispose existing custom footer
		if (this.customFooter?.dispose) {
			this.customFooter.dispose();
		}

		// Remove current footer from UI
		if (this.customFooter) {
			this.ui.removeChild(this.customFooter);
		} else {
			this.ui.removeChild(this.footer);
		}

		if (factory) {
			// Create and add custom footer, passing the data provider
			this.customFooter = factory(this.ui, theme, this.footerDataProvider);
			this.ui.addChild(this.customFooter);
		} else {
			// Restore built-in footer
			this.customFooter = undefined;
			this.ui.addChild(this.footer);
		}

		this.ui.requestRender();
	}

	/**
	 * Set a custom header component, or restore the built-in header.
	 */
	private setExtensionHeader(factory: ((tui: TUI, thm: Theme) => Component & { dispose?(): void }) | undefined): void {
		// Header may not be initialized yet if called during early initialization
		if (!this.builtInHeader) {
			return;
		}

		// Dispose existing custom header
		if (this.customHeader?.dispose) {
			this.customHeader.dispose();
		}

		// Find the index of the current header in the header container
		const currentHeader = this.customHeader || this.builtInHeader;
		const index = this.headerContainer.children.indexOf(currentHeader);

		if (factory) {
			// Create and add custom header
			this.customHeader = factory(this.ui, theme);
			if (index !== -1) {
				this.headerContainer.children[index] = this.customHeader;
			} else {
				// If not found (e.g. builtInHeader was never added), add at the top
				this.headerContainer.children.unshift(this.customHeader);
			}
		} else {
			// Restore built-in header
			this.customHeader = undefined;
			if (index !== -1) {
				this.headerContainer.children[index] = this.builtInHeader;
			}
		}

		// Header is committed content (child 0 of the TUI, before committedChildCount);
		// requestRender() only re-renders the live region and would silently drop this change.
		this.ui.recommitAll();
	}

	private addExtensionTerminalInputListener(
		handler: (data: string) => { consume?: boolean; data?: string } | undefined,
	): () => void {
		const unsubscribe = this.ui.addInputListener(handler);
		this.extensionTerminalInputUnsubscribers.add(unsubscribe);
		return () => {
			unsubscribe();
			this.extensionTerminalInputUnsubscribers.delete(unsubscribe);
		};
	}

	private clearExtensionTerminalInputListeners(): void {
		for (const unsubscribe of this.extensionTerminalInputUnsubscribers) {
			unsubscribe();
		}
		this.extensionTerminalInputUnsubscribers.clear();
	}

	private defaultInterruptWorkingMessage(): string {
		return `${this.defaultWorkingMessage} (${keyText("app.interrupt")} to interrupt)`;
	}

	private setEditorInlineStatus(text: string | null): void {
		this.defaultEditor.setInlineStatus(text);
		if (this.editor === this.defaultEditor) return;

		this.editor.setInlineStatus?.(text);
		if (!text || this.editor.setInlineStatus || this.warnedMissingInlineStatus) return;

		this.warnedMissingInlineStatus = true;
		this.showWarning(
			"Custom editor component does not support inline working status; progress and interrupt hints may be hidden.",
		);
	}

	private renderWorkingIndicator(): void {
		if (!this.inlineStatusOwner) return;
		const frame = this.workingFrames[this.workingFrame] ?? this.workingFrames[0];
		this.setEditorInlineStatus(`${this.inlineStatusSpinner(frame)} ${theme.fg("muted", this.currentWorkingMessage)}`);
	}

	private startInlineStatus(
		owner: InlineStatusOwner,
		message: string,
		spinner: (spinner: string) => string = (frame) => theme.fg("accent", frame),
	): void {
		this.stopInlineStatus();
		this.inlineStatusOwner = owner;
		this.inlineStatusSpinner = spinner;
		this.currentWorkingMessage = message;
		this.workingFrame = 0;
		this.renderWorkingIndicator();
		this.workingInterval = setInterval(() => {
			this.workingFrame = (this.workingFrame + 1) % this.workingFrames.length;
			this.renderWorkingIndicator();
		}, 80);
	}

	private stopInlineStatus(owner?: InlineStatusOwner): void {
		if (owner && this.inlineStatusOwner !== owner) return;
		if (this.workingInterval) {
			clearInterval(this.workingInterval);
			this.workingInterval = undefined;
		}
		if (this.inlineStatusOwner) {
			this.inlineStatusOwner = undefined;
			this.currentWorkingMessage = this.defaultWorkingMessage;
			this.inlineStatusSpinner = (spinner) => theme.fg("accent", spinner);
			this.setEditorInlineStatus(null);
		}
	}

	private startInlineLoader(
		owner: Exclude<InlineStatusOwner, "agent">,
		message: string,
		spinner: (spinner: string) => string = (frame) => theme.fg("accent", frame),
	): InlineStatusHandle {
		this.startInlineStatus(owner, message, spinner);
		return {
			stop: () => this.stopInlineStatus(owner),
			setText: (text: string) => {
				if (this.inlineStatusOwner !== owner) return;
				this.currentWorkingMessage = text;
				this.renderWorkingIndicator();
			},
		};
	}

	private startAgentWorking(message?: string): void {
		this.stopAgentWorking();
		this.isAgentWorking = true;
		this.startInlineStatus("agent", message || this.defaultInterruptWorkingMessage());
	}

	private stopAgentWorking(): void {
		if (this.isAgentWorking) {
			this.isAgentWorking = false;
			this.stopInlineStatus("agent");
		}
	}

	private stopAllInlineStatus(): void {
		this.isAgentWorking = false;
		this.pendingWorkingMessage = undefined;
		this.stopInlineStatus();
		this.autoCompactionLoader = undefined;
		this.retryLoader = undefined;
		if (this.autoCompactionEscapeHandler) {
			this.defaultEditor.onEscape = this.autoCompactionEscapeHandler;
			this.autoCompactionEscapeHandler = undefined;
		}
		if (this.retryEscapeHandler) {
			this.defaultEditor.onEscape = this.retryEscapeHandler;
			this.retryEscapeHandler = undefined;
		}
	}

	private setWorkingMessage(message?: string): void {
		const nextMessage = message || this.defaultInterruptWorkingMessage();
		if (this.isAgentWorking) {
			this.currentWorkingMessage = nextMessage;
			this.renderWorkingIndicator();
		} else {
			// Queue message for when the next agent_start arrives.
			this.pendingWorkingMessage = message;
		}
	}

	/**
	 * Create the ExtensionUIContext for extensions.
	 */
	private createExtensionUIContext(): ExtensionUIContext {
		return {
			select: (title, options, opts) =>
				this.enqueueExtensionDialog(() => this.showExtensionSelector(title, options, opts), {
					signal: opts?.signal,
					abortedValue: undefined,
				}),
			confirm: (title, message, opts) =>
				this.enqueueExtensionDialog(() => this.showExtensionConfirm(title, message, opts), {
					signal: opts?.signal,
					abortedValue: false,
				}),
			input: (title, placeholder, opts) =>
				this.enqueueExtensionDialog(() => this.showExtensionInput(title, placeholder, opts), {
					signal: opts?.signal,
					abortedValue: undefined,
				}),
			ask: (request, opts) =>
				this.enqueueExtensionDialog(() => this.showExtensionAsk(request, opts), {
					signal: opts?.signal,
					abortedValue: undefined,
				}),
			notify: (message, type) => this.showExtensionNotify(message, type),
			onTerminalInput: (handler) => this.addExtensionTerminalInputListener(handler),
			setStatus: (key, text) => this.setExtensionStatus(key, text),
			setWorkingMessage: (message) => this.setWorkingMessage(message),
			setWidget: (key, content, options) => this.setExtensionWidget(key, content, options),
			setFooter: (factory) => this.setExtensionFooter(factory),
			setHeader: (factory) => this.setExtensionHeader(factory),
			setTitle: (title) => this.ui.terminal.setTitle(title),
			custom: (factory, options) => this.enqueueExtensionDialog(() => this.showExtensionCustom(factory, options)),
			pasteToEditor: (text) => this.editor.handleInput(`\x1b[200~${text}\x1b[201~`),
			setEditorText: (text) => this.editor.setText(text),
			getEditorText: () => this.editor.getExpandedText?.() ?? this.editor.getText(),
			editor: (title, prefill) => this.enqueueExtensionDialog(() => this.showExtensionEditor(title, prefill)),
			setEditorComponent: (factory) => this.setCustomEditorComponent(factory),
			get theme() {
				return theme;
			},
			getAllThemes: () => getAvailableThemesWithPaths(),
			getTheme: (name) => getThemeByName(name),
			setTheme: (themeOrName) => {
				if (themeOrName instanceof Theme) {
					setThemeInstance(themeOrName);
					this.ui.requestRender();
					return { success: true };
				}
				const result = setTheme(themeOrName, true);
				if (result.success) {
					if (this.settingsManager.getTheme() !== themeOrName) {
						this.settingsManager.setTheme(themeOrName);
					}
					this.ui.requestRender();
				}
				return result;
			},
			getToolsExpanded: () => this.toolOutputExpanded,
			setToolsExpanded: (expanded) => this.setToolsExpanded(expanded),
		};
	}

	/** Serialize every blocking extension dialog that can take over keyboard focus. */
	private enqueueExtensionDialog<T>(
		open: () => Promise<T>,
		opts?: { signal?: AbortSignal; abortedValue: T },
	): Promise<T> {
		if (!opts?.signal) {
			const result = this.extensionDialogQueue.then(open, open);
			this.extensionDialogQueue = result.then(
				() => undefined,
				() => undefined,
			);
			return result;
		}
		const { signal, abortedValue } = opts;
		if (signal.aborted) return Promise.resolve(abortedValue);

		// Settle the caller as soon as a queued dialog aborts, even if an earlier
		// unbounded dialog still owns the UI. Its queue slot remains as a no-op so
		// later dialogs keep their FIFO order.
		let onQueuedAbort!: () => void;
		const aborted = new Promise<T>((resolve) => {
			onQueuedAbort = () => resolve(abortedValue);
			signal.addEventListener("abort", onQueuedAbort, { once: true });
		});
		const run = () => {
			signal.removeEventListener("abort", onQueuedAbort);
			return signal.aborted ? Promise.resolve(abortedValue) : open();
		};
		const queued = this.extensionDialogQueue.then(run, run);
		this.extensionDialogQueue = queued.then(
			() => undefined,
			() => undefined,
		);
		return Promise.race([queued, aborted]).finally(() => signal.removeEventListener("abort", onQueuedAbort));
	}

	/**
	 * Show a selector for extensions.
	 */
	private showExtensionSelector(
		title: string,
		options: string[],
		opts?: ExtensionUIDialogOptions,
	): Promise<string | undefined> {
		return new Promise((resolve) => {
			if (opts?.signal?.aborted) {
				resolve(undefined);
				return;
			}

			const onAbort = () => {
				this.hideExtensionSelector();
				resolve(undefined);
			};
			opts?.signal?.addEventListener("abort", onAbort, { once: true });

			this.extensionSelector = new ExtensionSelectorComponent(
				title,
				options,
				(option) => {
					opts?.signal?.removeEventListener("abort", onAbort);
					this.hideExtensionSelector();
					resolve(option);
				},
				() => {
					opts?.signal?.removeEventListener("abort", onAbort);
					this.hideExtensionSelector();
					resolve(undefined);
				},
				{ tui: this.ui, timeout: opts?.timeout },
			);

			this.editorContainer.clear();
			this.editorContainer.addChild(this.extensionSelector);
			this.ui.setFocus(this.extensionSelector);
			this.ui.requestRender();
		});
	}

	/**
	 * Hide the extension selector.
	 */
	private hideExtensionSelector(): void {
		this.extensionSelector?.dispose();
		this.extensionSelector = undefined;
		this.restoreEditorComponent();
	}

	/**
	 * Show a confirmation dialog for extensions.
	 */
	private async showExtensionConfirm(
		title: string,
		message: string,
		opts?: ExtensionUIDialogOptions,
	): Promise<boolean> {
		const result = await this.showExtensionSelector(`${title}\n${message}`, ["Yes", "No"], opts);
		return result === "Yes";
	}

	/**
	 * Show a text input for extensions.
	 */
	private showExtensionInput(
		title: string,
		placeholder?: string,
		opts?: ExtensionUIDialogOptions,
	): Promise<string | undefined> {
		return new Promise((resolve) => {
			if (opts?.signal?.aborted) {
				resolve(undefined);
				return;
			}

			const onAbort = () => {
				this.hideExtensionInput();
				resolve(undefined);
			};
			opts?.signal?.addEventListener("abort", onAbort, { once: true });

			this.extensionInput = new ExtensionInputComponent(
				title,
				placeholder,
				(value) => {
					opts?.signal?.removeEventListener("abort", onAbort);
					this.hideExtensionInput();
					resolve(value);
				},
				() => {
					opts?.signal?.removeEventListener("abort", onAbort);
					this.hideExtensionInput();
					resolve(undefined);
				},
				{ tui: this.ui, timeout: opts?.timeout },
			);

			this.editorContainer.clear();
			this.editorContainer.addChild(this.extensionInput);
			this.ui.setFocus(this.extensionInput);
			this.ui.requestRender();
		});
	}

	/**
	 * Hide the extension input.
	 */
	private hideExtensionInput(): void {
		this.extensionInput?.dispose();
		this.extensionInput = undefined;
		this.restoreEditorComponent();
	}

	/**
	 * Show a rich multi-question ask_user wizard for extensions/built-in tools.
	 * One call renders one wizard; the whole batch resolves together on Submit,
	 * and Esc/timeout stops the current turn.
	 */
	private showExtensionAsk(request: AskRequest, opts?: ExtensionUIDialogOptions): Promise<AskResult | undefined> {
		return new Promise((resolve) => {
			if (opts?.signal?.aborted) {
				resolve(undefined);
				return;
			}

			const onAbort = () => {
				this.hideExtensionAsk();
				resolve(undefined);
			};
			opts?.signal?.addEventListener("abort", onAbort, { once: true });

			this.extensionAsk = new AskWizardComponent(
				request,
				(result) => {
					opts?.signal?.removeEventListener("abort", onAbort);
					this.hideExtensionAsk();
					resolve(result);
				},
				() => {
					opts?.signal?.removeEventListener("abort", onAbort);
					this.hideExtensionAsk();
					// The wizard-level escape action means stop the whole turn, not
					// continue without an answer. Mirror the default editor's Escape
					// behavior, including background-agent and queued-message cleanup.
					this.cancelBackgroundAgents();
					this.restoreQueuedMessagesToEditor({ abort: true });
					resolve(undefined);
				},
				{ tui: this.ui, timeout: opts?.timeout },
			);

			this.editorContainer.clear();
			this.editorContainer.addChild(this.extensionAsk);
			this.ui.setFocus(this.extensionAsk);
			this.ui.requestRender();
		});
	}

	/**
	 * Hide the ask_user wizard.
	 */
	private hideExtensionAsk(): void {
		this.extensionAsk?.dispose();
		this.extensionAsk = undefined;
		this.restoreEditorComponent();
	}

	/**
	 * Show a multi-line editor for extensions (with Ctrl+G support).
	 */
	private showExtensionEditor(title: string, prefill?: string): Promise<string | undefined> {
		return new Promise((resolve) => {
			this.extensionEditor = new ExtensionEditorComponent(
				this.ui,
				this.keybindings,
				title,
				prefill,
				(value) => {
					this.hideExtensionEditor();
					resolve(value);
				},
				() => {
					this.hideExtensionEditor();
					resolve(undefined);
				},
			);

			this.editorContainer.clear();
			this.editorContainer.addChild(this.extensionEditor);
			this.ui.setFocus(this.extensionEditor);
			this.ui.requestRender();
		});
	}

	/**
	 * Hide the extension editor.
	 */
	private hideExtensionEditor(): void {
		this.extensionEditor = undefined;
		this.restoreEditorComponent();
	}

	/**
	 * Set a custom editor component from an extension.
	 * Pass undefined to restore the default editor.
	 */
	private setCustomEditorComponent(
		factory: ((tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => EditorComponent) | undefined,
	): void {
		// Save text from current editor before switching
		const currentText = this.editor.getText();

		this.editorContainer.clear();

		if (factory) {
			// Create the custom editor with tui, theme, and keybindings
			const newEditor = factory(this.ui, getEditorTheme(), this.keybindings);

			// Wire up callbacks from the default editor
			newEditor.onSubmit = this.defaultEditor.onSubmit;
			newEditor.onChange = this.defaultEditor.onChange;

			// Copy text from previous editor
			newEditor.setText(currentText);

			// Copy appearance settings if supported
			if (newEditor.borderColor !== undefined) {
				newEditor.borderColor = this.defaultEditor.borderColor;
			}
			if (newEditor.setPaddingX !== undefined) {
				newEditor.setPaddingX(this.defaultEditor.getPaddingX());
			}

			// Set autocomplete if supported
			if (newEditor.setAutocompleteProvider && this.autocompleteProvider) {
				newEditor.setAutocompleteProvider(this.autocompleteProvider);
			}

			// If extending CustomEditor, copy app-level handlers
			// Use duck typing since instanceof fails across jiti module boundaries
			const customEditor = newEditor as unknown as Record<string, unknown>;
			if ("actionHandlers" in customEditor && customEditor.actionHandlers instanceof Map) {
				if (!customEditor.onEscape) {
					customEditor.onEscape = () => this.defaultEditor.onEscape?.();
				}
				if (!customEditor.onCtrlD) {
					customEditor.onCtrlD = () => this.defaultEditor.onCtrlD?.();
				}
				if (!customEditor.onPasteImage) {
					customEditor.onPasteImage = () => this.defaultEditor.onPasteImage?.();
				}
				if (!customEditor.onExtensionShortcut) {
					customEditor.onExtensionShortcut = (data: string) => this.defaultEditor.onExtensionShortcut?.(data);
				}
				// Copy action handlers (clear, suspend, model switching, etc.)
				for (const [action, handler] of this.defaultEditor.actionHandlers) {
					(customEditor.actionHandlers as Map<string, () => void>).set(action, handler);
				}
			}

			this.editor = newEditor;
		} else {
			// Restore default editor with text from custom editor
			this.defaultEditor.setText(currentText);
			this.editor = this.defaultEditor;
		}

		if (this.isAgentWorking) {
			this.renderWorkingIndicator();
		}
		this.editorContainer.addChild(this.editor as Component);
		this.ui.setFocus(this.editor as Component);
		this.ui.requestRender();
	}

	/**
	 * Show a notification for extensions.
	 */
	private showExtensionNotify(message: string, type?: "info" | "warning" | "error"): void {
		if (type === "error") {
			this.showError(message);
		} else if (type === "warning") {
			this.showWarning(message);
		} else {
			this.showStatus(message);
		}
	}

	/** Show a custom component with keyboard focus. Overlay mode renders on top of existing content. */
	private async showExtensionCustom<T>(
		factory: (
			tui: TUI,
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (result: T) => void,
		) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
		options?: {
			overlay?: boolean;
			overlayOptions?: OverlayOptions | (() => OverlayOptions);
			onHandle?: (handle: OverlayHandle) => void;
		},
	): Promise<T> {
		const savedText = this.editor.getText();
		const isOverlay = options?.overlay ?? false;

		const restoreEditor = () => {
			this.editor.setText(savedText);
			this.restoreEditorComponent();
		};

		return new Promise((resolve, reject) => {
			let component: Component & { dispose?(): void };
			let closed = false;

			const close = (result: T) => {
				if (closed) return;
				closed = true;
				if (isOverlay) this.ui.hideOverlay();
				else restoreEditor();
				// Note: both branches above already call requestRender
				resolve(result);
				try {
					component?.dispose?.();
				} catch {
					/* ignore dispose errors */
				}
			};

			Promise.resolve(factory(this.ui, theme, this.keybindings, close))
				.then((c) => {
					if (closed) return;
					component = c;
					if (isOverlay) {
						// Resolve overlay options - can be static or dynamic function
						const resolveOptions = (): OverlayOptions | undefined => {
							if (options?.overlayOptions) {
								const opts =
									typeof options.overlayOptions === "function"
										? options.overlayOptions()
										: options.overlayOptions;
								return opts;
							}
							// Fallback: use component's width property if available
							const w = (component as { width?: number }).width;
							return w ? { width: w } : undefined;
						};
						const handle = this.ui.showOverlay(component, resolveOptions());
						// Expose handle to caller for visibility control
						options?.onHandle?.(handle);
					} else {
						this.editorContainer.clear();
						this.editorContainer.addChild(component);
						this.ui.setFocus(component);
						this.ui.requestRender();
					}
				})
				.catch((err) => {
					if (closed) return;
					if (!isOverlay) restoreEditor();
					reject(err);
				});
		});
	}

	/**
	 * Show an extension error in the UI.
	 */
	private showExtensionError(extensionPath: string, error: string, stack?: string): void {
		const errorMsg = `Extension "${extensionPath}" error: ${error}`;
		const errorText = new Text(theme.fg("error", errorMsg), 1, 0, undefined, true);
		this.chatContainer.addChild(errorText);
		if (stack) {
			// Show stack trace in dim color, indented
			const stackLines = stack
				.split("\n")
				.slice(1) // Skip first line (duplicates error message)
				.map((line) => theme.fg("dim", `  ${line.trim()}`))
				.join("\n");
			if (stackLines) {
				this.chatContainer.addChild(new Text(stackLines, 1, 0, undefined, true));
			}
		}
		this.ui.requestRender();
	}

	// =========================================================================
	// Key Handlers
	// =========================================================================

	private setupKeyHandlers(): void {
		// Set up handlers on defaultEditor - they use this.editor for text access
		// so they work correctly regardless of which editor is active
		this.defaultEditor.onEscape = () => {
			// Always clear ghost text on Escape (CustomEditor intercepts before super.handleInput)
			this.editor.setGhostText?.(null);
			if (this.isAgentWorking) {
				this.cancelBackgroundAgents();
				this.restoreQueuedMessagesToEditor({ abort: true });
			} else if (getRunningBackgroundAgents().length > 0) {
				this.cancelBackgroundAgents();
			} else if (this.session.isBashRunning) {
				this.session.abortBash();
			} else if (this.isBashMode) {
				this.editor.setText("");
				this.isBashMode = false;
				this.updateEditorBorderColor();
			} else if (!this.editor.getText().trim()) {
				// Double-escape with empty editor triggers /tree, /fork, or nothing based on setting
				const action = this.settingsManager.getDoubleEscapeAction();
				if (action !== "none") {
					const now = Date.now();
					if (now - this.lastEscapeTime < 500) {
						if (action === "tree") {
							this.showTreeSelector();
						} else {
							this.showUserMessageSelector();
						}
						this.lastEscapeTime = 0;
					} else {
						this.lastEscapeTime = now;
					}
				}
			}
		};

		// Register app action handlers
		this.defaultEditor.onAction("app.clear", () => this.handleCtrlC());
		this.defaultEditor.onCtrlD = () => this.handleCtrlD();
		this.defaultEditor.onAction("app.suspend", () => this.handleCtrlZ());
		this.defaultEditor.onAction("app.thinking.cycle", () => this.cycleThinkingLevel());
		this.defaultEditor.onAction("app.model.cycleForward", () => this.cycleModel("forward"));
		this.defaultEditor.onAction("app.model.cycleBackward", () => this.cycleModel("backward"));

		// Global debug handler on TUI (works regardless of focus)
		this.ui.onDebug = () => this.handleDebugCommand();
		this.defaultEditor.onAction("app.model.select", () => this.showModelSelector());
		this.defaultEditor.onAction("app.tools.expand", () => this.toggleToolOutputExpansion());
		this.defaultEditor.onAction("app.thinking.toggle", () => this.toggleThinkingBlockVisibility());
		this.defaultEditor.onAction("app.tasks.toggle", () => this.toggleTasksPanel());
		this.defaultEditor.onAction("app.editor.external", () => this.openExternalEditor());
		this.defaultEditor.onAction("app.message.followUp", () => this.handleFollowUp());
		this.defaultEditor.onAction("app.message.dequeue", () => this.handleDequeue());
		this.defaultEditor.onAction("app.session.new", () => this.handleClearCommand());
		this.defaultEditor.onAction("app.session.tree", () => this.showTreeSelector());
		this.defaultEditor.onAction("app.session.fork", () => this.showUserMessageSelector());
		this.defaultEditor.onAction("app.session.resume", () => this.showSessionSelector());
		this.defaultEditor.onAction("app.clipboard.copyMessages", () => this.showCopySelector());

		this.defaultEditor.onChange = (text: string) => {
			const wasBashMode = this.isBashMode;
			this.isBashMode = text.trimStart().startsWith("!");
			if (wasBashMode !== this.isBashMode) {
				this.updateEditorBorderColor();
			}
		};

		// Handle clipboard image paste (triggered on Ctrl+V)
		this.defaultEditor.onPasteImage = () => {
			this.handleClipboardImagePaste();
		};
	}

	private async handleClipboardImagePaste(): Promise<void> {
		try {
			const image = await readClipboardImage();
			if (!image) {
				return;
			}

			// Write to temp file
			const tmpDir = os.tmpdir();
			const ext = extensionForImageMimeType(image.mimeType) ?? "png";
			const fileName = `dreb-clipboard-${crypto.randomUUID()}.${ext}`;
			const filePath = path.join(tmpDir, fileName);
			fs.writeFileSync(filePath, Buffer.from(image.bytes));

			// Insert file path directly
			this.editor.insertTextAtCursor?.(filePath);
			this.ui.requestRender();
		} catch {
			// Silently ignore clipboard errors (may not have permission, etc.)
		}
	}

	private setupEditorSubmitHandler(): void {
		this.defaultEditor.onSubmit = async (text: string) => {
			text = text.trim();
			if (!text) return;

			// Handle commands
			if (text === "/settings") {
				this.showSettingsSelector();
				this.editor.setText("");
				return;
			}
			if (text === "/scoped-models") {
				this.editor.setText("");
				await this.showModelsSelector();
				return;
			}
			if (text === "/model" || text.startsWith("/model ")) {
				const searchTerm = text.startsWith("/model ") ? text.slice(7).trim() : undefined;
				this.editor.setText("");
				await this.handleModelCommand(searchTerm);
				return;
			}
			if (text.startsWith("/export")) {
				await this.handleExportCommand(text);
				this.editor.setText("");
				return;
			}
			if (text.startsWith("/import")) {
				await this.handleImportCommand(text);
				this.editor.setText("");
				return;
			}
			if (text === "/copy") {
				await this.handleCopyCommand();
				this.editor.setText("");
				return;
			}
			if (text === "/name" || text.startsWith("/name ")) {
				this.handleNameCommand(text);
				this.editor.setText("");
				return;
			}
			if (text === "/session") {
				this.handleSessionCommand();
				this.editor.setText("");
				return;
			}

			if (text === "/hotkeys") {
				this.handleHotkeysCommand();
				this.editor.setText("");
				return;
			}
			if (text === "/fork") {
				this.showUserMessageSelector();
				this.editor.setText("");
				return;
			}
			if (text === "/tree") {
				this.showTreeSelector();
				this.editor.setText("");
				return;
			}
			if (text === "/login") {
				this.showOAuthSelector("login");
				this.editor.setText("");
				return;
			}
			if (text === "/logout") {
				this.showOAuthSelector("logout");
				this.editor.setText("");
				return;
			}
			if (text === "/new") {
				this.editor.setText("");
				await this.handleClearCommand();
				return;
			}
			if (text === "/compact" || text.startsWith("/compact ")) {
				const customInstructions = text.startsWith("/compact ") ? text.slice(9).trim() : undefined;
				this.editor.setText("");
				await this.handleCompactCommand(customInstructions);
				return;
			}
			if (text === "/dream" || text.startsWith("/dream ")) {
				this.editor.setText("");
				await this.handleDreamCommand(text);
				return;
			}
			if (text === "/reload") {
				this.editor.setText("");
				await this.handleReloadCommand();
				return;
			}
			if (text === "/debug") {
				this.handleDebugCommand();
				this.editor.setText("");
				return;
			}
			if (text === "/arminsayshi") {
				this.handleArminSaysHi();
				this.editor.setText("");
				return;
			}
			if (text === "/buddy" || text.startsWith("/buddy ")) {
				const subcommand = text.startsWith("/buddy ") ? text.slice(7).trim() : "";
				this.editor.setText("");
				await this.handleBuddyCommand(subcommand);
				return;
			}
			if (text === "/resume") {
				this.showSessionSelector();
				this.editor.setText("");
				return;
			}
			if (text === "/quit") {
				this.editor.setText("");
				await this.shutdown();
				return;
			}

			// Handle bash command (! for normal, !! for excluded from context)
			if (text.startsWith("!")) {
				const isExcluded = text.startsWith("!!");
				const command = isExcluded ? text.slice(2).trim() : text.slice(1).trim();
				if (command) {
					if (this.session.isBashRunning) {
						this.showWarning("A bash command is already running. Press Esc to cancel it first.");
						this.editor.setText(text);
						return;
					}
					this.editor.addToHistory?.(text);
					await this.handleBashCommand(command, isExcluded);
					this.isBashMode = false;
					this.updateEditorBorderColor();
					return;
				}
			}

			// Capture user message for buddy context and reset idle timer.
			// refreshVisibility() first, so a /buddy off from another concurrent
			// instance unmounts this TUI's widget as the user resumes interacting.
			this.buddyController.refreshVisibility();
			this.buddyController.appendContext(`User: ${text}`);
			this.buddyController.markActivity();
			this.buddyController.resetIdleTimer();

			// Name-call detection for buddy (must run before all early-return paths)
			if (this.buddyController.detectNameCall(text) && this.buddyComponent) {
				this.editor.setText("");
				this.buddyController.handleNameCall(text).catch(() => {
					/* handleNameCall() logs errors internally */
				});
				return;
			}

			// Queue input during compaction (extension commands execute immediately)
			if (this.session.isCompacting) {
				if (this.isExtensionCommand(text)) {
					this.editor.addToHistory?.(text);
					this.editor.setText("");
					await this.session.prompt(text);
				} else {
					this.queueCompactionMessage(text, "steer");
				}
				return;
			}

			// If streaming, use prompt() with steer behavior
			// This handles extension commands (execute immediately), prompt template expansion, and queueing
			if (this.session.isStreaming) {
				this.editor.addToHistory?.(text);
				this.editor.setText("");
				await this.session.prompt(text, { streamingBehavior: "steer" });
				this.updatePendingMessagesDisplay();
				this.ui.requestRender();
				return;
			}

			// Normal message submission

			// First, move any pending bash components to chat
			this.flushPendingBashComponents();

			if (this.onInputCallback) {
				this.onInputCallback(text);
			}
			this.editor.addToHistory?.(text);
		};
	}

	private subscribeToAgent(): void {
		this.unsubscribe = this.session.subscribe(async (event) => {
			await this.handleEvent(event);
		});
	}

	private async handleEvent(event: AgentSessionEvent): Promise<void> {
		if (!this.isInitialized) {
			await this.init();
		}

		this.footer.invalidate();

		switch (event.type) {
			case "agent_start":
				// Clear ghost text when a new agent turn starts
				this.editor.setGhostText?.(null);
				// Restore main escape handler if retry handler is still active
				// (retry success event fires later, but we need main handler now)
				if (this.retryEscapeHandler) {
					this.defaultEditor.onEscape = this.retryEscapeHandler;
					this.retryEscapeHandler = undefined;
				}
				if (this.retryLoader) {
					this.retryLoader.stop();
					this.retryLoader = undefined;
				}
				this.statusContainer.clear();
				this.startAgentWorking(this.pendingWorkingMessage);
				this.pendingWorkingMessage = undefined;
				break;

			case "message_start":
				if (event.message.role === "custom") {
					this.addMessageToChat(event.message);
					this.ui.requestRender();
				} else if (event.message.role === "user") {
					this.addMessageToChat(event.message);
					this.updatePendingMessagesDisplay();
					this.ui.requestRender();
				} else if (event.message.role === "assistant") {
					// Defensive: remove stale streaming component if one exists (e.g. missed stream_retry)
					if (this.streamingComponent) {
						this.chatContainer.removeChild(this.streamingComponent);
						this.streamingComponent = undefined;
						this.streamingMessage = undefined;
					}
					this.streamingComponent = new AssistantMessageComponent(
						undefined,
						this.hideThinkingBlock,
						this.getMarkdownThemeWithSettings(),
					);
					this.streamingMessage = event.message;
					this.chatContainer.addChild(this.streamingComponent);
					this.streamingComponent.updateContent(this.streamingMessage);
					this.ui.requestRender();
				}
				break;

			case "message_update":
				if (this.streamingComponent && event.message.role === "assistant") {
					this.streamingMessage = event.message;
					this.streamingComponent.updateContent(this.streamingMessage);

					for (const content of this.streamingMessage.content) {
						if (content.type === "toolCall") {
							if (!this.pendingTools.has(content.id)) {
								const component = new ToolExecutionComponent(
									content.name,
									content.id,
									content.arguments,
									{
										showImages: this.settingsManager.getShowImages(),
									},
									this.getRegisteredToolDefinition(content.name),
									this.ui,
								);
								component.setExpanded(this.toolOutputExpanded);
								this.chatContainer.addChild(component);
								this.pendingTools.set(content.id, component);
							} else {
								const component = this.pendingTools.get(content.id);
								if (component) {
									component.updateArgs(content.arguments);
								}
							}
						}
					}
					this.ui.requestRender();
				}
				break;

			case "message_end":
				if (event.message.role === "user") break;
				if (this.streamingComponent && event.message.role === "assistant") {
					this.streamingMessage = event.message;
					let errorMessage: string | undefined;
					if (this.streamingMessage.stopReason === "aborted") {
						const retryAttempt = this.session.retryAttempt;
						errorMessage =
							retryAttempt > 0
								? `Aborted after ${retryAttempt} retry attempt${retryAttempt > 1 ? "s" : ""}`
								: "Operation aborted";
						this.streamingMessage.errorMessage = errorMessage;
					}
					this.streamingComponent.updateContent(this.streamingMessage);

					if (this.streamingMessage.stopReason === "aborted" || this.streamingMessage.stopReason === "error") {
						if (!errorMessage) {
							errorMessage = this.streamingMessage.errorMessage || "Error";
						}
						for (const [, component] of this.pendingTools.entries()) {
							component.updateResult({
								content: [{ type: "text", text: errorMessage }],
								isError: true,
							});
						}
						this.pendingTools.clear();
					} else {
						// Args are now complete - trigger diff computation for edit tools
						for (const [, component] of this.pendingTools.entries()) {
							component.setArgsComplete();
						}
					}
					this.streamingComponent = undefined;
					this.streamingMessage = undefined;
					this.footer.invalidate();
				}
				// Capture assistant response for buddy context
				this.buddyController.handleEvent(event);
				// Capture context for tab title generation
				this.tabTitleGenerator?.onMessageEnd(event.message);
				// Defer commit until after the next render paints the final state
				this.commitNeeded = true;
				this.ui.requestRender();
				break;

			case "tool_execution_start": {
				let component = this.pendingTools.get(event.toolCallId);
				if (!component) {
					component = new ToolExecutionComponent(
						event.toolName,
						event.toolCallId,
						event.args,
						{
							showImages: this.settingsManager.getShowImages(),
						},
						this.getRegisteredToolDefinition(event.toolName),
						this.ui,
					);
					component.setExpanded(this.toolOutputExpanded);
					this.chatContainer.addChild(component);
					this.pendingTools.set(event.toolCallId, component);
				}
				component.markExecutionStarted();
				this.ui.requestRender();
				break;
			}

			case "tool_execution_update": {
				const component = this.pendingTools.get(event.toolCallId);
				if (component) {
					component.updateResult({ ...event.partialResult, isError: false }, true);
					this.ui.requestRender();
				}
				break;
			}

			case "tool_execution_end": {
				const component = this.pendingTools.get(event.toolCallId);
				if (component) {
					component.updateResult({ ...event.result, isError: event.isError });
					this.pendingTools.delete(event.toolCallId);
					// Wire up Kitty conversion callback for deferred commit
					component.onConversionComplete = () => {
						this.commitNeeded = true;
						this.ui.requestRender();
					};
					// Defer commit until after the next render paints the final state
					this.commitNeeded = true;
					this.ui.requestRender();
				}
				// Buddy context + reaction for tool execution
				this.buddyController.handleEvent(event);
				// Tab title auto-generation
				this.tabTitleGenerator?.onToolEnd(event);
				break;
			}

			case "agent_end":
				if (this.retryLoader) {
					this.retryLoader.stop();
					this.retryLoader = undefined;
				}
				this.stopAgentWorking();
				this.statusContainer.clear();
				if (this.streamingComponent) {
					this.chatContainer.removeChild(this.streamingComponent);
					this.streamingComponent = undefined;
					this.streamingMessage = undefined;
				}
				this.pendingTools.clear();
				// Defer final commit sweep — all remaining finalized components will
				// move to scrollback after the next render paints their final state
				this.commitNeeded = true;

				await this.checkShutdownRequested();

				// Buddy reaction: session wrap-up quip
				this.buddyController.handleEvent(event);

				await this.footerDataProvider.refreshDailyCost();
				this.ui.requestRender();
				break;

			case "auto_compaction_start": {
				// Keep editor active; submissions are queued during compaction.
				// Set up escape to abort auto-compaction
				this.autoCompactionEscapeHandler = this.defaultEditor.onEscape;
				this.defaultEditor.onEscape = () => {
					this.session.abortCompaction();
				};
				// Show compacting indicator inside the editor line so start/end is constant-height.
				this.statusContainer.clear();
				const reasonText = event.reason === "overflow" ? "Context overflow detected, " : "";
				this.autoCompactionLoader = this.startInlineLoader(
					"autoCompaction",
					`${reasonText}Auto-compacting... (${keyText("app.interrupt")} to cancel)`,
				);
				break;
			}

			case "auto_compaction_end": {
				// Restore escape handler
				if (this.autoCompactionEscapeHandler) {
					this.defaultEditor.onEscape = this.autoCompactionEscapeHandler;
					this.autoCompactionEscapeHandler = undefined;
				}
				// Stop loader
				if (this.autoCompactionLoader) {
					this.autoCompactionLoader.stop();
					this.autoCompactionLoader = undefined;
					this.statusContainer.clear();
				}
				// Handle result
				if (event.aborted) {
					this.showStatus("Auto-compaction cancelled");
				} else if (event.result) {
					// Rebuild chat to show compacted state
					this.rebuildChatFromMessages();
					this.tryCommitPrefix();
					this.ui.recommitAll();
					// Add compaction component at bottom so user sees it without scrolling
					this.addMessageToChat({
						role: "compactionSummary",
						tokensBefore: event.result.tokensBefore,
						summary: event.result.summary,
						timestamp: Date.now(),
					});
					this.footer.invalidate();
				} else if (event.errorMessage) {
					// Compaction failed (e.g., quota exceeded, API error)
					this.chatContainer.addChild(new Spacer(1));
					this.chatContainer.addChild(new Text(theme.fg("error", event.errorMessage), 1, 0, undefined, true));
				}
				void this.flushCompactionQueue({ willRetry: event.willRetry });
				this.ui.requestRender();
				break;
			}

			case "auto_retry_start": {
				// Set up escape to abort retry
				this.retryEscapeHandler = this.defaultEditor.onEscape;
				this.defaultEditor.onEscape = () => {
					this.session.abortRetry();
				};
				// Show retry indicator inside the editor line so start/end is constant-height.
				this.statusContainer.clear();
				const delaySeconds = Math.round(event.delayMs / 1000);
				this.retryLoader = this.startInlineLoader(
					"autoRetry",
					`Retrying (${event.attempt}/${event.maxAttempts}) in ${delaySeconds}s... (${keyText("app.interrupt")} to cancel)`,
					(spinner) => theme.fg("warning", spinner),
				);
				break;
			}

			case "auto_retry_end": {
				// Restore escape handler
				if (this.retryEscapeHandler) {
					this.defaultEditor.onEscape = this.retryEscapeHandler;
					this.retryEscapeHandler = undefined;
				}
				// Stop loader
				if (this.retryLoader) {
					this.retryLoader.stop();
					this.retryLoader = undefined;
					this.statusContainer.clear();
				}
				// Show error only on final failure (success shows normal response)
				if (!event.success) {
					this.showError(`Retry failed after ${event.attempt} attempts: ${event.finalError || "Unknown error"}`);
				}
				this.ui.requestRender();
				break;
			}

			case "stream_retry": {
				// Remove the ghost streaming component left from the dropped stream
				if (this.streamingComponent) {
					this.chatContainer.removeChild(this.streamingComponent);
					this.streamingComponent = undefined;
					this.streamingMessage = undefined;
				}
				// Clear any pending tool components from the failed partial
				for (const [, component] of this.pendingTools.entries()) {
					this.chatContainer.removeChild(component);
				}
				this.pendingTools.clear();
				// Warn in the chat scrollback — keep the inline working indicator active so ESC
				// aborts via the normal agent-working path (same AbortController).
				this.showWarning(`Stream dropped, retrying (${event.attempt}/${event.maxAttempts})…`);
				break;
			}

			case "length_retry": {
				// Remove the ghost streaming component left from the truncated stream
				if (this.streamingComponent) {
					this.chatContainer.removeChild(this.streamingComponent);
					this.streamingComponent = undefined;
					this.streamingMessage = undefined;
				}
				// Clear any pending tool components from the truncated partial
				for (const [, component] of this.pendingTools.entries()) {
					this.chatContainer.removeChild(component);
				}
				this.pendingTools.clear();
				// Warn in the chat scrollback — keep the inline working indicator active so ESC
				// aborts via the normal agent-working path (same AbortController).
				this.showWarning(
					`Response truncated, retrying at the configured output limit (${event.attempt}/${event.maxAttempts})…`,
				);
				break;
			}

			case "subagent_arbitration": {
				const message = formatDispatchArbitrationRecord(event);
				if (event.status === "failure") this.showWarning(message);
				else this.showStatus(message);
				this.updateBackgroundAgentStatus();
				break;
			}

			case "background_agent_start": {
				this.updateBackgroundAgentStatus();
				break;
			}

			case "background_agent_end": {
				await this.footerDataProvider.refreshSubagentSessionCost();
				this.updateBackgroundAgentStatus();
				break;
			}

			case "parent_paused_for_background_agents": {
				const count = event.runningAgentCount;
				const agentWord = count === 1 ? "agent" : "agents";
				this.showStatus(
					`Paused automatically — ${count} background ${agentWord} still working. dreb will resume when they report back, or send a message to continue. (configure via backgroundAgents settings)`,
				);
				this.updateBackgroundAgentStatus();
				break;
			}

			case "tasks_update": {
				this.tasksPanel.update(event.tasks);
				this.ui.requestRender();
				break;
			}

			case "suggest_next": {
				// Show suggestion as ghost text if editor is empty
				if (this.editor.setGhostText && this.editor.getText() === "") {
					this.editor.setGhostText(event.command);
				}
				break;
			}

			case "context_window_upgrade": {
				// Auto context tier upgrade (e.g. Kimi K3 256k → 1M); cache is
				// preserved server-side and no compaction occurred.
				this.showStatus(
					`${event.modelId} context window upgraded: ${Math.round(event.fromContextWindow / 1024)}k → ${Math.round(event.toContextWindow / 1048576)}M (cache preserved)`,
				);
				this.footer.invalidate();
				break;
			}
		}
	}

	/** Update the footer status line with running background agent count. */
	private updateBackgroundAgentStatus(): void {
		const running = getRunningBackgroundAgents();
		if (running.length === 0) {
			this.footerDataProvider.setExtensionStatus("bg-agents", undefined);
		} else {
			const types = running.map((a) => a.agentType);
			const label =
				running.length === 1
					? `1 background agent (${types[0]})`
					: `${running.length} background agents (${types.join(", ")})`;
			const interrupt = keyText("app.interrupt");
			this.footerDataProvider.setExtensionStatus(
				"bg-agents",
				theme.fg("accent", `⟳ ${label}`) + theme.fg("muted", ` (${interrupt} to cancel)`),
			);
		}
		this.footer.invalidate();
		this.ui.requestRender();
	}

	/** Cancel all running background agents. The completion callback still fires with the result
	 *  (including cancellation context), so no separate message is needed here. */
	private cancelBackgroundAgents(): void {
		const running = getRunningBackgroundAgents();
		if (running.length === 0) return;
		abortBackgroundAgents();
		this.updateBackgroundAgentStatus();
	}

	/** Extract text content from a user message */
	private getUserMessageText(message: Message): string {
		if (message.role !== "user") return "";
		const textBlocks =
			typeof message.content === "string"
				? [{ type: "text", text: message.content }]
				: message.content.filter((c: { type: string }) => c.type === "text");
		return textBlocks.map((c) => (c as { text: string }).text).join("");
	}

	/**
	 * Show a status message in the chat.
	 *
	 * If multiple status messages are emitted back-to-back (without anything else being added to the chat),
	 * we update the previous status line instead of appending new ones to avoid log spam.
	 */
	private showStatus(message: string): void {
		const children = this.chatContainer.children;
		const last = children.length > 0 ? children[children.length - 1] : undefined;
		const secondLast = children.length > 1 ? children[children.length - 2] : undefined;

		if (last && secondLast && last === this.lastStatusText && secondLast === this.lastStatusSpacer) {
			this.lastStatusText.setText(theme.fg("dim", message));
			this.ui.requestRender();
			return;
		}

		const spacer = new Spacer(1);
		const text = new Text(theme.fg("dim", message), 1, 0, undefined, true);
		this.chatContainer.addChild(spacer);
		this.chatContainer.addChild(text);
		this.lastStatusSpacer = spacer;
		this.lastStatusText = text;
		this.ui.requestRender();
	}

	private addMessageToChat(message: AgentMessage, options?: { populateHistory?: boolean }): void {
		switch (message.role) {
			case "bashExecution": {
				const component = new BashExecutionComponent(message.command, this.ui, message.excludeFromContext);
				if (message.output) {
					component.appendOutput(message.output);
				}
				component.setComplete(
					message.exitCode,
					message.cancelled,
					message.truncated ? ({ truncated: true } as TruncationResult) : undefined,
					message.fullOutputPath,
				);
				this.chatContainer.addChild(component);
				break;
			}
			case "custom": {
				if (message.display) {
					const renderer = this.session.extensionRunner?.getMessageRenderer(message.customType);
					const component = new CustomMessageComponent(message, renderer, this.getMarkdownThemeWithSettings());
					component.setExpanded(this.toolOutputExpanded);
					this.chatContainer.addChild(component);
				}
				break;
			}
			case "compactionSummary": {
				this.chatContainer.addChild(new Spacer(1));
				const component = new CompactionSummaryMessageComponent(message, this.getMarkdownThemeWithSettings());
				component.setExpanded(this.toolOutputExpanded);
				this.chatContainer.addChild(component);
				break;
			}
			case "branchSummary": {
				this.chatContainer.addChild(new Spacer(1));
				const component = new BranchSummaryMessageComponent(message, this.getMarkdownThemeWithSettings());
				component.setExpanded(this.toolOutputExpanded);
				this.chatContainer.addChild(component);
				break;
			}
			case "user": {
				const textContent = this.getUserMessageText(message);
				if (textContent) {
					const skillBlock = parseSkillBlock(textContent);
					if (skillBlock) {
						// Render skill block (collapsible)
						this.chatContainer.addChild(new Spacer(1));
						const component = new SkillInvocationMessageComponent(
							skillBlock,
							this.getMarkdownThemeWithSettings(),
						);
						component.setExpanded(this.toolOutputExpanded);
						this.chatContainer.addChild(component);
						// Render user message separately if present
						if (skillBlock.userMessage) {
							const userComponent = new UserMessageComponent(
								skillBlock.userMessage,
								this.getMarkdownThemeWithSettings(),
							);
							this.chatContainer.addChild(userComponent);
						}
					} else {
						const userComponent = new UserMessageComponent(textContent, this.getMarkdownThemeWithSettings());
						this.chatContainer.addChild(userComponent);
					}
					if (options?.populateHistory) {
						this.editor.addToHistory?.(textContent);
					}
				}
				break;
			}
			case "assistant": {
				const assistantComponent = new AssistantMessageComponent(
					message,
					this.hideThinkingBlock,
					this.getMarkdownThemeWithSettings(),
				);
				this.chatContainer.addChild(assistantComponent);
				break;
			}
			case "toolResult": {
				// Tool results are rendered inline with tool calls, handled separately
				break;
			}
			default: {
				const _exhaustive: never = message;
			}
		}
	}

	/**
	 * Render session context to chat. Used for initial load and rebuild after compaction.
	 * @param sessionContext Session context to render
	 * @param options.updateFooter Update footer state
	 * @param options.populateHistory Add user messages to editor history
	 */
	private renderSessionContext(
		sessionContext: SessionContext,
		options: { updateFooter?: boolean; populateHistory?: boolean } = {},
	): void {
		this.pendingTools.clear();

		if (options.updateFooter) {
			this.footer.invalidate();
			this.updateEditorBorderColor();
		}

		for (const message of sessionContext.messages) {
			// Assistant messages need special handling for tool calls
			if (message.role === "assistant") {
				this.addMessageToChat(message);
				// Render tool call components
				for (const content of message.content) {
					if (content.type === "toolCall") {
						const component = new ToolExecutionComponent(
							content.name,
							content.id,
							content.arguments,
							{ showImages: this.settingsManager.getShowImages() },
							this.getRegisteredToolDefinition(content.name),
							this.ui,
						);
						component.setExpanded(this.toolOutputExpanded);
						this.chatContainer.addChild(component);

						if (message.stopReason === "aborted" || message.stopReason === "error") {
							let errorMessage: string;
							if (message.stopReason === "aborted") {
								const retryAttempt = this.session.retryAttempt;
								errorMessage =
									retryAttempt > 0
										? `Aborted after ${retryAttempt} retry attempt${retryAttempt > 1 ? "s" : ""}`
										: "Operation aborted";
							} else {
								errorMessage = message.errorMessage || "Error";
							}
							component.updateResult({ content: [{ type: "text", text: errorMessage }], isError: true });
						} else {
							this.pendingTools.set(content.id, component);
						}
					}
				}
			} else if (message.role === "toolResult") {
				// Match tool results to pending tool components
				const component = this.pendingTools.get(message.toolCallId);
				if (component) {
					component.updateResult(message);
					this.pendingTools.delete(message.toolCallId);
				}
			} else {
				// All other messages use standard rendering
				this.addMessageToChat(message, options);
			}
		}

		this.pendingTools.clear();
		this.ui.requestRender();
	}

	renderInitialMessages(): void {
		// Get aligned messages and entries from session context
		const context = this.sessionManager.buildSessionContext();
		this.renderSessionContext(context, {
			updateFooter: true,
			populateHistory: true,
		});

		// Show compaction info if session was compacted
		const allEntries = this.sessionManager.getEntries();
		const compactionCount = allEntries.filter((e) => e.type === "compaction").length;
		if (compactionCount > 0) {
			const times = compactionCount === 1 ? "1 time" : `${compactionCount} times`;
			this.showStatus(`Session compacted ${times}`);
		}
	}

	async getUserInput(): Promise<string> {
		return new Promise((resolve) => {
			this.onInputCallback = (text: string) => {
				this.onInputCallback = undefined;
				resolve(text);
			};
		});
	}

	private rebuildChatFromMessages(): void {
		// Clear both containers (committed content will be re-committed after rebuild).
		// Callers that use this for global actions should also call
		// tryCommitPrefix() + ui.recommitAll() after.
		this.committedChatContainer.clear();
		this.chatContainer.clear();
		const context = this.sessionManager.buildSessionContext();
		this.renderSessionContext(context);
	}

	// =========================================================================
	// Key handlers
	// =========================================================================

	private handleCtrlC(): void {
		const now = Date.now();
		if (now - this.lastSigintTime < 500) {
			void this.shutdown();
		} else {
			this.clearEditor();
			this.lastSigintTime = now;
		}
	}

	private handleCtrlD(): void {
		// Only called when editor is empty (enforced by CustomEditor)
		void this.shutdown();
	}

	/**
	 * Gracefully shutdown the agent.
	 * Emits shutdown event to extensions, then exits.
	 */
	private isShuttingDown = false;

	private async shutdown(): Promise<void> {
		if (this.isShuttingDown) return;
		this.isShuttingDown = true;

		// Emit shutdown event to extensions
		const extensionRunner = this.session.extensionRunner;
		if (extensionRunner?.hasHandlers("session_shutdown")) {
			await extensionRunner.emit({
				type: "session_shutdown",
			});
		}

		// Wait for any pending renders to complete
		// requestRender() uses process.nextTick(), so we wait one tick
		await new Promise((resolve) => process.nextTick(resolve));

		// Drain any in-flight Kitty key release events before stopping.
		// This prevents escape sequences from leaking to the parent shell over slow SSH.
		await this.ui.terminal.drainInput(1000);

		this.stop();
		process.exit(0);
	}

	/**
	 * Check if shutdown was requested and perform shutdown if so.
	 */
	private async checkShutdownRequested(): Promise<void> {
		if (!this.shutdownRequested) return;
		await this.shutdown();
	}

	private handleCtrlZ(): void {
		// Keep the event loop alive while suspended. Without this, stopping the TUI
		// can leave Node with no ref'ed handles, causing the process to exit on fg
		// before the SIGCONT handler gets a chance to restore the terminal.
		const suspendKeepAlive = setInterval(() => {}, 2 ** 30);

		// Ignore SIGINT while suspended so Ctrl+C in the terminal does not
		// kill the backgrounded process. The handler is removed on resume.
		const ignoreSigint = () => {};
		process.on("SIGINT", ignoreSigint);

		// Set up handler to restore TUI when resumed
		process.once("SIGCONT", () => {
			clearInterval(suspendKeepAlive);
			process.removeListener("SIGINT", ignoreSigint);
			this.ui.start();
			this.activateStderrGuard();
			// stop() moved the cursor, so hardwareCursorRow is stale. recommitAll()
			// uses position-independent sequences (2J/H/3J) — safe after terminal takeover.
			this.ui.recommitAll();
		});

		try {
			// Stop the TUI (restore terminal to normal mode)
			restoreStderr();
			this.ui.stop();

			// Send SIGTSTP to process group (pid=0 means all processes in group)
			process.kill(0, "SIGTSTP");
		} catch (error) {
			clearInterval(suspendKeepAlive);
			process.removeListener("SIGINT", ignoreSigint);
			throw error;
		}
	}

	private async handleFollowUp(): Promise<void> {
		const text = (this.editor.getExpandedText?.() ?? this.editor.getText()).trim();
		if (!text) return;

		// Queue input during compaction (extension commands execute immediately)
		if (this.session.isCompacting) {
			if (this.isExtensionCommand(text)) {
				this.editor.addToHistory?.(text);
				this.editor.setText("");
				await this.session.prompt(text);
			} else {
				this.queueCompactionMessage(text, "followUp");
			}
			return;
		}

		// Alt+Enter queues a follow-up message (waits until agent finishes)
		// This handles extension commands (execute immediately), prompt template expansion, and queueing
		if (this.session.isStreaming) {
			this.editor.addToHistory?.(text);
			this.editor.setText("");
			await this.session.prompt(text, { streamingBehavior: "followUp" });
			this.updatePendingMessagesDisplay();
			this.ui.requestRender();
		}
		// If not streaming, Alt+Enter acts like regular Enter (trigger onSubmit)
		else if (this.editor.onSubmit) {
			this.editor.onSubmit(text);
		}
	}

	private handleDequeue(): void {
		const restored = this.restoreQueuedMessagesToEditor();
		if (restored === 0) {
			this.showStatus("No queued messages to restore");
		} else {
			this.showStatus(`Restored ${restored} queued message${restored > 1 ? "s" : ""} to editor`);
		}
	}

	private updateEditorBorderColor(): void {
		if (this.isBashMode) {
			this.editor.borderColor = theme.getBashModeBorderColor();
		} else {
			const level = this.session.thinkingLevel || "off";
			this.editor.borderColor = theme.getThinkingBorderColor(level);
		}
		this.ui.requestRender();
	}

	private cycleThinkingLevel(): void {
		const newLevel = this.session.cycleThinkingLevel();
		if (newLevel === undefined) {
			this.showStatus("Current model does not support thinking");
		} else {
			this.footer.invalidate();
			this.updateEditorBorderColor();
			this.showStatus(`Thinking level: ${newLevel}`);
		}
	}

	private async cycleModel(direction: "forward" | "backward"): Promise<void> {
		try {
			const result = await this.session.cycleModel(direction);
			if (result === undefined) {
				const msg = this.session.scopedModels.length > 0 ? "Only one model in scope" : "Only one model available";
				this.showStatus(msg);
			} else {
				this.footer.invalidate();
				this.updateEditorBorderColor();
				const thinkingStr =
					result.model.reasoning && result.thinkingLevel !== "off" ? ` (thinking: ${result.thinkingLevel})` : "";
				this.showStatus(`Switched to ${result.model.name || result.model.id}${thinkingStr}`);
			}
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private toggleTasksPanel(): void {
		this.tasksPanel.toggleVisible();
		this.ui.requestRender();
		this.showStatus(`Tasks panel: ${this.tasksPanel.visible ? "visible" : "hidden"}`);
	}

	/**
	 * Clear committed and live chat, re-render from session state, commit the
	 * finalized prefix, and repaint everything. Used after session switches,
	 * imports, resumes, and navigation — any operation that replaces the
	 * displayed transcript with a different session's content.
	 */
	private resetChatDisplay(): void {
		this.committedChatContainer.clear();
		this.chatContainer.clear();
		this.renderInitialMessages();
		this.tryCommitPrefix();
		this.ui.recommitAll();
	}

	/**
	 * Scan the live chatContainer for the longest contiguous prefix of fully-finalized
	 * components, move them to committedChatContainer, and advance the TUI's committed
	 * boundary. This prevents the differential renderer from replaying history.
	 *
	 * A component is "finalized" if:
	 * - AssistantMessageComponent: not the active streamingComponent
	 * - ToolExecutionComponent: not in pendingTools AND no pending Kitty conversions
	 * - Any other component (Spacer, Text, etc.): always finalized
	 */
	private tryCommitPrefix(): void {
		let commitCount = 0;
		for (const child of this.chatContainer.children) {
			if (child instanceof AssistantMessageComponent) {
				if (child === this.streamingComponent) break; // still streaming
				commitCount++;
			} else if (child instanceof ToolExecutionComponent) {
				if (this.pendingTools.has(child.getToolCallId())) break; // still executing
				if (child.hasPendingConversions()) break; // Kitty conversion pending
				commitCount++;
			} else {
				commitCount++; // Spacer, Text, etc. — always safe
			}
		}

		if (commitCount === 0) return;

		// Move the finalized prefix from chatContainer to committedChatContainer
		const toCommit = this.chatContainer.children.splice(0, commitCount);
		for (const c of toCommit) {
			this.committedChatContainer.addChild(c);
		}

		// Update the TUI's committed line tracking
		this.ui.commit();
	}

	private toggleToolOutputExpansion(): void {
		this.setToolsExpanded(!this.toolOutputExpanded);
	}

	private setToolsExpanded(expanded: boolean): void {
		this.toolOutputExpanded = expanded;
		// Expand/collapse in both committed and live containers
		for (const child of this.committedChatContainer.children) {
			if (isExpandable(child)) {
				child.setExpanded(expanded);
			}
		}
		for (const child of this.chatContainer.children) {
			if (isExpandable(child)) {
				child.setExpanded(expanded);
			}
		}
		// Committed content changed — full re-commit to repaint
		this.ui.recommitAll();
	}

	private toggleThinkingBlockVisibility(): void {
		this.hideThinkingBlock = !this.hideThinkingBlock;
		this.settingsManager.setHideThinkingBlock(this.hideThinkingBlock);

		// Full rebuild: rebuildChatFromMessages() clears both containers internally
		this.rebuildChatFromMessages();

		// If streaming, re-add the streaming component with updated visibility and re-render
		if (this.streamingComponent && this.streamingMessage) {
			this.streamingComponent.setHideThinkingBlock(this.hideThinkingBlock);
			this.streamingComponent.updateContent(this.streamingMessage);
			this.chatContainer.addChild(this.streamingComponent);
		}

		// Committed content rebuilt — full re-commit to repaint
		this.tryCommitPrefix();
		this.ui.recommitAll();

		this.showStatus(`Thinking blocks: ${this.hideThinkingBlock ? "hidden" : "visible"}`);
	}

	private openExternalEditor(): void {
		// Determine editor (respect $VISUAL, then $EDITOR)
		const editorCmd = process.env.VISUAL || process.env.EDITOR;
		if (!editorCmd) {
			this.showWarning("No editor configured. Set $VISUAL or $EDITOR environment variable.");
			return;
		}

		const currentText = this.editor.getExpandedText?.() ?? this.editor.getText();
		const tmpFile = path.join(os.tmpdir(), `dreb-editor-${Date.now()}.dreb.md`);

		try {
			// Write current content to temp file
			fs.writeFileSync(tmpFile, currentText, "utf-8");

			// Stop TUI and restore stderr to release terminal for editor
			restoreStderr();
			this.ui.stop();

			// Split by space to support editor arguments (e.g., "code --wait")
			const [editor, ...editorArgs] = editorCmd.split(" ");

			// Spawn editor synchronously with inherited stdio for interactive editing
			const result = spawnSync(editor, [...editorArgs, tmpFile], {
				stdio: "inherit",
				shell: process.platform === "win32",
			});

			// On successful exit (status 0), replace editor content
			if (result.status === 0) {
				const newContent = fs.readFileSync(tmpFile, "utf-8").replace(/\n$/, "");
				this.editor.setText(newContent);
			}
			// On non-zero exit, keep original text (no action needed)
		} finally {
			// Clean up temp file
			try {
				fs.unlinkSync(tmpFile);
			} catch {
				// Ignore cleanup errors
			}

			// Restart TUI and re-intercept stderr
			this.ui.start();
			this.activateStderrGuard();
			// stop() moved the cursor, so hardwareCursorRow is stale. recommitAll()
			// uses position-independent sequences (2J/H/3J) — safe after terminal takeover.
			this.ui.recommitAll();
		}
	}

	// =========================================================================
	// Stderr guard
	// =========================================================================

	/**
	 * Activate stderr interception, routing messages to the TUI chat feed.
	 * Errors are shown with error styling; everything else as warnings.
	 */
	private activateStderrGuard(): void {
		const callback: StderrCallback = (message, level) => {
			const trimmed = message.replace(/\n$/, "");
			if (trimmed.length === 0) return;
			if (level === "error") {
				this.showError(trimmed);
			} else {
				this.showWarning(trimmed);
			}
		};
		takeOverStderr(callback);
	}

	// =========================================================================
	// UI helpers
	// =========================================================================

	clearEditor(): void {
		this.editor.setText("");
		this.ui.requestRender();
	}

	showError(errorMessage: string): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("error", `Error: ${errorMessage}`), 1, 0, undefined, true));
		this.ui.requestRender();
	}

	showWarning(warningMessage: string): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("warning", `Warning: ${warningMessage}`), 1, 0, undefined, true));
		this.ui.requestRender();
	}

	showNewVersionNotification(newVersion: string): void {
		const action = theme.fg("accent", getUpdateInstruction("@dreb/coding-agent"));
		const updateInstruction = theme.fg("muted", `New version ${newVersion} is available. `) + action;

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.chatContainer.addChild(
			new Text(
				`${theme.bold(theme.fg("warning", "Update Available"))}\n${updateInstruction}`,
				1,
				0,
				undefined,
				true,
			),
		);
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.ui.requestRender();
	}

	showPackageUpdateNotification(packages: string[]): void {
		const action = theme.fg("accent", `${APP_NAME} update`);
		const updateInstruction = theme.fg("muted", "Package updates are available. Run ") + action;
		const packageLines = packages.map((pkg) => `- ${pkg}`).join("\n");

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.chatContainer.addChild(
			new Text(
				`${theme.bold(theme.fg("warning", "Package Updates Available"))}\n${updateInstruction}\n${theme.fg("muted", "Packages:")}\n${packageLines}`,
				1,
				0,
				undefined,
				true,
			),
		);
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.ui.requestRender();
	}

	/**
	 * Get all queued messages (read-only).
	 * Combines session queue and compaction queue.
	 */
	private getAllQueuedMessages(): { steering: string[]; followUp: string[] } {
		return {
			steering: [
				...this.session.getSteeringMessages(),
				...this.compactionQueuedMessages.filter((msg) => msg.mode === "steer").map((msg) => msg.text),
			],
			followUp: [
				...this.session.getFollowUpMessages(),
				...this.compactionQueuedMessages.filter((msg) => msg.mode === "followUp").map((msg) => msg.text),
			],
		};
	}

	/**
	 * Clear all queued messages and return their contents.
	 * Clears both session queue and compaction queue.
	 */
	private clearAllQueues(): { steering: string[]; followUp: string[] } {
		const { steering, followUp } = this.session.clearQueue();
		const compactionSteering = this.compactionQueuedMessages
			.filter((msg) => msg.mode === "steer")
			.map((msg) => msg.text);
		const compactionFollowUp = this.compactionQueuedMessages
			.filter((msg) => msg.mode === "followUp")
			.map((msg) => msg.text);
		this.compactionQueuedMessages = [];
		return {
			steering: [...steering, ...compactionSteering],
			followUp: [...followUp, ...compactionFollowUp],
		};
	}

	private updatePendingMessagesDisplay(): void {
		this.pendingMessagesContainer.clear();
		const { steering: steeringMessages, followUp: followUpMessages } = this.getAllQueuedMessages();
		if (steeringMessages.length > 0 || followUpMessages.length > 0) {
			this.pendingMessagesContainer.addChild(new Spacer(1));
			for (const message of steeringMessages) {
				const text = theme.fg("dim", `Steering: ${message}`);
				this.pendingMessagesContainer.addChild(new TruncatedText(text, 1, 0));
			}
			for (const message of followUpMessages) {
				const text = theme.fg("dim", `Follow-up: ${message}`);
				this.pendingMessagesContainer.addChild(new TruncatedText(text, 1, 0));
			}
			const dequeueHint = this.getAppKeyDisplay("app.message.dequeue");
			const hintText = theme.fg("dim", `↳ ${dequeueHint} to edit all queued messages`);
			this.pendingMessagesContainer.addChild(new TruncatedText(hintText, 1, 0));
		}
	}

	private restoreQueuedMessagesToEditor(options?: { abort?: boolean; currentText?: string }): number {
		const { steering, followUp } = this.clearAllQueues();
		const allQueued = [...steering, ...followUp];
		if (allQueued.length === 0) {
			this.updatePendingMessagesDisplay();
			if (options?.abort) {
				this.session.abortCompaction();
				this.agent.abort();
			}
			return 0;
		}
		// A dequeue/Escape has already restored these inputs. Advance the generation
		// so their session rejection handlers do not restore duplicate copies.
		this.compactionRestoreGeneration++;
		const queuedText = allQueued.join("\n\n");
		const currentText = options?.currentText ?? this.editor.getText();
		const combinedText = [queuedText, currentText].filter((t) => t.trim()).join("\n\n");
		this.editor.setText(combinedText);
		this.updatePendingMessagesDisplay();
		if (options?.abort) {
			this.session.abortCompaction();
			this.agent.abort();
		}
		return allQueued.length;
	}

	private scheduleCompactionRestore(text: string, sequence: number): void {
		this.compactionRestoreQueue.push({ text, sequence });
		if (this.compactionRestoreScheduled) return;
		this.compactionRestoreScheduled = true;
		queueMicrotask(() => {
			this.compactionRestoreScheduled = false;
			const restored = this.compactionRestoreQueue.splice(0).sort((a, b) => a.sequence - b.sequence);
			const queuedText = restored.map((message) => message.text).join("\n\n");
			const currentText = this.editor.getText();
			this.editor.setText([queuedText, currentText].filter((value) => value.trim()).join("\n\n"));
			this.updatePendingMessagesDisplay();
		});
	}

	private queueCompactionMessage(text: string, mode: "steer" | "followUp"): void {
		const sequence = this.compactionInputSequence++;
		const restoreGeneration = this.compactionRestoreGeneration;
		this.editor.addToHistory?.(text);
		this.editor.setText("");
		if (this.session.isAutoCompactionInProgress) {
			// Reserve the input in the session immediately. Ordinary Enter input is a
			// prompt request, not an explicit RPC steer: the first released input must
			// be able to start a turn after compaction, while later input can steer or
			// follow up behind that run. Explicit session.steer()/followUp() callers
			// retain their queue-only behavior when no later raw prompt needs a turn.
			let dispatched = false;
			const delivery = this.session.prompt(text, {
				...(mode === "followUp" ? { streamingBehavior: "followUp" as const } : {}),
				[promptDispatchCallback]: () => {
					dispatched = true;
				},
			});
			void delivery.catch((error) => {
				if (!dispatched && restoreGeneration === this.compactionRestoreGeneration) {
					this.scheduleCompactionRestore(text, sequence);
				}
				this.showError(`Failed to send queued message: ${error instanceof Error ? error.message : String(error)}`);
				this.updatePendingMessagesDisplay();
			});
		} else {
			// Manual compaction and branch summaries retain their existing UI queue.
			this.compactionQueuedMessages.push({ text, mode });
		}
		this.updatePendingMessagesDisplay();
		this.showStatus("Queued message for after compaction");
	}

	private isExtensionCommand(text: string): boolean {
		if (!text.startsWith("/")) return false;

		const extensionRunner = this.session.extensionRunner;
		if (!extensionRunner) return false;

		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		return !!extensionRunner.getCommand(commandName);
	}

	private flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void> {
		if (this.compactionFlushPromise) return this.compactionFlushPromise;
		const run = this._flushCompactionQueue(options);
		this.compactionFlushPromise = run;
		const finish = () => {
			if (this.compactionFlushPromise === run) this.compactionFlushPromise = undefined;
			// Messages submitted while the previous batch was awaiting an extension hook
			// get their own serialized flush rather than being restored into this batch.
			if (this.compactionQueuedMessages.length > 0) void this.flushCompactionQueue(options);
		};
		void run.then(finish, finish);
		return run;
	}

	private async _flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void> {
		if (this.compactionQueuedMessages.length === 0) {
			this.updatePendingMessagesDisplay();
			return;
		}

		const queuedMessages = [...this.compactionQueuedMessages];
		this.compactionQueuedMessages = [];
		this.updatePendingMessagesDisplay();

		const restoreUndispatched = (index: number, error: unknown) => {
			const remaining = queuedMessages.slice(index);
			if (remaining.length > 0) {
				const currentText = this.editor.getText();
				this.editor.setText(
					[remaining.map((message) => message.text).join("\n\n"), currentText]
						.filter((text) => text.trim())
						.join("\n\n"),
				);
			}
			this.updatePendingMessagesDisplay();
			this.showError(
				`Failed to send queued message${queuedMessages.length > 1 ? "s" : ""}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		};

		let nextIndex = 0;
		try {
			if (options?.willRetry) {
				for (let index = 0; index < queuedMessages.length; index++) {
					const message = queuedMessages[index];
					if (this.isExtensionCommand(message.text)) {
						await this.session.prompt(message.text);
					} else if (message.mode === "followUp") {
						await this.session.followUp(message.text);
					} else {
						await this.session.steer(message.text);
					}
					nextIndex = index + 1;
				}
				this.updatePendingMessagesDisplay();
				return;
			}

			const firstPromptIndex = queuedMessages.findIndex((message) => !this.isExtensionCommand(message.text));
			if (firstPromptIndex === -1) {
				for (let index = 0; index < queuedMessages.length; index++) {
					await this.session.prompt(queuedMessages[index].text);
					nextIndex = index + 1;
				}
				this.updatePendingMessagesDisplay();
				return;
			}

			for (let index = 0; index < firstPromptIndex; index++) {
				await this.session.prompt(queuedMessages[index].text);
				nextIndex = index + 1;
			}

			// The first prompt owns the turn. Wait for its actual handoff (or
			// settlement) before sending later messages, so a pre-dispatch failure
			// can restore the unsent batch without duplicating a started run.
			const firstPrompt = queuedMessages[firstPromptIndex];
			let notifyAgentStarted: (() => void) | undefined;
			const agentStarted = new Promise<void>((resolve) => {
				notifyAgentStarted = resolve;
			});
			const promptOutcome = this.session
				.prompt(firstPrompt.text, {
					[promptDispatchCallback]: () => notifyAgentStarted?.(),
				})
				.then(
					() => ({ status: "fulfilled" as const }),
					(error: unknown) => ({ status: "rejected" as const, error }),
				);
			const handoff = await Promise.race([
				agentStarted.then(() => "started" as const),
				promptOutcome.then(() => "settled" as const),
			]);
			if (handoff === "settled") {
				const outcome = await promptOutcome;
				if (outcome.status === "rejected") {
					restoreUndispatched(firstPromptIndex, outcome.error);
					return;
				}
			}
			nextIndex = firstPromptIndex + 1;
			void promptOutcome.then((outcome) => {
				if (outcome.status === "rejected") {
					this.showError(
						`Failed to send queued message: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`,
					);
				}
			});

			for (let index = firstPromptIndex + 1; index < queuedMessages.length; index++) {
				const message = queuedMessages[index];
				if (this.isExtensionCommand(message.text)) {
					await this.session.prompt(message.text);
				} else if (message.mode === "followUp") {
					await this.session.followUp(message.text);
				} else {
					await this.session.steer(message.text);
				}
				nextIndex = index + 1;
			}
			this.updatePendingMessagesDisplay();
		} catch (error) {
			// Only messages not yet handed off are returned to the editor. Executed
			// commands and already-dispatched prompts are never repeated.
			restoreUndispatched(nextIndex, error);
		}
	}

	/** Move pending bash components from pending area to chat */
	private flushPendingBashComponents(): void {
		for (const component of this.pendingBashComponents) {
			this.pendingMessagesContainer.removeChild(component);
			this.chatContainer.addChild(component);
		}
		this.pendingBashComponents = [];
	}

	// =========================================================================
	// Selectors
	// =========================================================================

	/**
	 * Restore an editor component into the editor container after an inline modal
	 * (selector, dialog, input, loader) was shown in its place, and repaint.
	 *
	 * Uses recommitAll() rather than requestRender(): an inline modal can grow the
	 * live region tall enough to push committed content up into terminal scrollback.
	 * Closing it shrinks the live region, and a differential redraw can't pull that
	 * committed content back down — leaving ghost whitespace below the prompt.
	 * recommitAll() repaints the whole transcript with position-independent sequences.
	 * Safe here: these modals are interactive and the user is at the bottom with no
	 * agent streaming.
	 */
	private restoreEditorComponent(editor: Component = this.editor): void {
		this.editorContainer.clear();
		this.editorContainer.addChild(editor);
		this.ui.setFocus(editor);
		this.ui.recommitAll();
	}

	/**
	 * Shows a selector component in place of the editor.
	 * @param create Factory that receives a `done` callback and returns the component and focus target
	 */
	private showSelector(create: (done: () => void) => { component: Component; focus: Component }): void {
		const done = () => {
			this.restoreEditorComponent();
		};
		const { component, focus } = create(done);
		this.editorContainer.clear();
		this.editorContainer.addChild(component);
		this.ui.setFocus(focus);
		this.ui.requestRender();
	}

	private async handleSubagentArbiterSettingsChange(settings: SubagentArbiterSettings): Promise<boolean> {
		if (this.settingsManager.hasGlobalSettingsLoadError()) {
			this.showError(
				"Cannot write Dispatch Arbiter settings: the global settings file failed to load. Fix or remove the corrupt settings.json first.",
			);
			return false;
		}
		if (settings.enabled) {
			if (!settings.model) {
				this.showError("Choose an exact Dispatch Arbiter model before enabling it.");
				return false;
			}
			const slash = settings.model.indexOf("/");
			const arbiterModel =
				slash > 0
					? this.session.modelRegistry.find(settings.model.slice(0, slash), settings.model.slice(slash + 1))
					: undefined;
			if (!arbiterModel) {
				this.showError(`Dispatch Arbiter model "${settings.model}" is not available.`);
				return false;
			}
			// Only an explicit thinking level is validated. When unset, the arbiter sends no
			// reasoning and the provider applies the model's thinking-off config (matches RPC
			// and the runtime arbiter).
			if (settings.thinking !== undefined) {
				const thinkingValidation = validateThinkingLevelForModel(arbiterModel, settings.thinking);
				if (!thinkingValidation.ok) {
					this.showError(thinkingValidation.error);
					return false;
				}
			}
			try {
				loadAndValidateModelRoutingGuide(
					settings.guidePath,
					process.cwd(),
					this.session.scopedModels.map(({ model }) => `${model.provider}/${model.id}`),
				);
			} catch (error) {
				this.showError(`Dispatch Arbiter is not ready: ${error instanceof Error ? error.message : String(error)}`);
				return false;
			}
		}

		this.settingsManager.drainErrors();
		try {
			this.settingsManager.setGlobalSubagentArbiterSettings(settings);
			await this.settingsManager.flush();
		} catch (error) {
			try {
				this.settingsManager.reload();
			} catch {}
			this.showError(
				`Failed to persist Dispatch Arbiter settings: ${error instanceof Error ? error.message : String(error)}`,
			);
			return false;
		}
		const writeErrors = this.settingsManager.drainErrors();
		if (writeErrors.length > 0) {
			try {
				this.settingsManager.reload();
			} catch {}
			this.showError(
				`Failed to persist Dispatch Arbiter settings: ${writeErrors
					.map((entry) => `${entry.scope}: ${entry.error.message}`)
					.join("; ")}`,
			);
			return false;
		}

		this.showStatus(
			settings.enabled
				? `Dispatch Arbiter enabled (${settings.model}, thinking ${settings.thinking ?? "off"}).`
				: "Dispatch Arbiter disabled.",
		);
		return true;
	}

	private showSettingsSelector(): void {
		this.showSelector((done) => {
			// Discover agent types for agent models section
			const agentTypes = discoverAgentTypes(process.cwd());
			const agentNames = Array.from(agentTypes.keys()).sort();
			const availableModels = this.session.modelRegistry.getAvailable();
			const availableModelIds = availableModels.map((m) => `${m.provider}/${m.id}`);

			const currentModel = this.session.model;
			const thinkingDisplaySupported = currentModel ? supportsAdaptiveThinking(currentModel) : false;
			const thinkingDisplay = currentModel
				? (resolveThinkingDisplay(currentModel, this.settingsManager.getModelThinkingDisplay(currentModel.id)) ??
					"summarized")
				: "summarized";

			const selector = new SettingsSelectorComponent(
				{
					autoCompact: this.session.autoCompactionEnabled,
					continueAfterAutoCompaction: this.settingsManager.getContinueAfterAutoCompaction(),
					showImages: this.settingsManager.getShowImages(),
					autoResizeImages: this.settingsManager.getImageAutoResize(),
					blockImages: this.settingsManager.getBlockImages(),
					enableSkillCommands: this.settingsManager.getEnableSkillCommands(),
					steeringMode: this.session.steeringMode,
					followUpMode: this.session.followUpMode,
					transport: this.settingsManager.getTransport(),
					thinkingLevel: this.session.thinkingLevel,
					availableThinkingLevels: this.session.getAvailableThinkingLevels(),
					currentTheme: this.settingsManager.getTheme() || "dark",
					availableThemes: getAvailableThemes(),
					hideThinkingBlock: this.hideThinkingBlock,
					singleModelMode: this.settingsManager.getSingleModelMode(),
					thinkingDisplaySupported,
					thinkingDisplay,
					doubleEscapeAction: this.settingsManager.getDoubleEscapeAction(),
					treeFilterMode: this.settingsManager.getTreeFilterMode(),
					showHardwareCursor: this.settingsManager.getShowHardwareCursor(),
					editorPaddingX: this.settingsManager.getEditorPaddingX(),
					autocompleteMaxVisible: this.settingsManager.getAutocompleteMaxVisible(),
					quietStartup: this.settingsManager.getQuietStartup(),
					autoLoadNestedContext: this.settingsManager.getAutoLoadNestedContext(),
					maxConcurrentSubagents: this.settingsManager.getMaxConcurrentSubagents(),
					agentModels: this.settingsManager.getAgentModels(),
					agentNames: agentNames,
					availableModelIds,
					subagentArbiter: this.settingsManager.getGlobalSubagentArbiterSettings() ?? {},
				},
				{
					onAutoCompactChange: (enabled) => {
						this.session.setAutoCompactionEnabled(enabled);
						this.footer.setAutoCompactEnabled(enabled);
					},
					onContinueAfterAutoCompactionChange: (enabled) => {
						this.settingsManager.setContinueAfterAutoCompaction(enabled);
					},
					onAutoLoadNestedContextChange: (enabled) => {
						this.settingsManager.setAutoLoadNestedContext(enabled);
					},
					onShowImagesChange: (enabled) => {
						this.settingsManager.setShowImages(enabled);
						for (const child of this.committedChatContainer.children) {
							if (child instanceof ToolExecutionComponent) {
								child.setShowImages(enabled);
							}
						}
						for (const child of this.chatContainer.children) {
							if (child instanceof ToolExecutionComponent) {
								child.setShowImages(enabled);
							}
						}
						// Committed content changed — full re-commit to repaint
						this.ui.recommitAll();
					},
					onAutoResizeImagesChange: (enabled) => {
						this.settingsManager.setImageAutoResize(enabled);
					},
					onBlockImagesChange: (blocked) => {
						this.settingsManager.setBlockImages(blocked);
					},
					onEnableSkillCommandsChange: (enabled) => {
						this.settingsManager.setEnableSkillCommands(enabled);
						this.setupAutocomplete(this.fdPath);
					},
					onSteeringModeChange: (mode) => {
						this.session.setSteeringMode(mode);
					},
					onFollowUpModeChange: (mode) => {
						this.session.setFollowUpMode(mode);
					},
					onTransportChange: (transport) => {
						this.settingsManager.setTransport(transport);
						this.session.agent.setTransport(transport);
					},
					onThinkingLevelChange: (level) => {
						this.session.setThinkingLevel(level);
						this.footer.invalidate();
						this.updateEditorBorderColor();
					},
					onThemeChange: (themeName) => {
						const result = setTheme(themeName, true);
						this.settingsManager.setTheme(themeName);
						this.ui.invalidate();
						if (!result.success) {
							this.showError(`Failed to load theme "${themeName}": ${result.error}\nFell back to dark theme.`);
						}
					},
					onThemePreview: (themeName) => {
						const result = setTheme(themeName, true);
						if (result.success) {
							this.ui.invalidate();
							this.ui.requestRender();
						}
					},
					onHideThinkingBlockChange: (hidden) => {
						this.hideThinkingBlock = hidden;
						this.settingsManager.setHideThinkingBlock(hidden);
						// Full rebuild: rebuildChatFromMessages() clears both containers
						this.rebuildChatFromMessages();
						this.tryCommitPrefix();
						this.ui.recommitAll();
					},
					onSingleModelModeChange: (enabled) => {
						// Takes effect from the next subagent spawn (read live at spawn time).
						this.settingsManager.setSingleModelMode(enabled);
					},
					onThinkingDisplayChange: (display) => {
						const model = this.session.model;
						if (!model) return;
						this.settingsManager.setModelThinkingDisplay(model.id, display);
						// Refresh the live agent so the change takes effect this session.
						const effective = resolveThinkingDisplay(
							model,
							this.settingsManager.getModelThinkingDisplay(model.id),
						);
						this.session.agent.thinkingDisplay = effective;
						// The toggle writes to GLOBAL settings, but getModelThinkingDisplay
						// resolves project-over-global. If a project-level modelSettings
						// override exists in .dreb/settings.json, it shadows the toggle and
						// the change silently has no effect. Fail loudly instead.
						if (supportsAdaptiveThinking(model) && effective !== display) {
							this.showWarning(
								`Thinking display for "${model.id}" was not changed: a project-level "modelSettings" override in .dreb/settings.json takes precedence (effective: "${effective}"). Remove or edit that override to use this toggle.`,
							);
						}
					},

					onQuietStartupChange: (enabled) => {
						this.settingsManager.setQuietStartup(enabled);
					},
					onDoubleEscapeActionChange: (action) => {
						this.settingsManager.setDoubleEscapeAction(action);
					},
					onTreeFilterModeChange: (mode) => {
						this.settingsManager.setTreeFilterMode(mode);
					},
					onShowHardwareCursorChange: (enabled) => {
						this.settingsManager.setShowHardwareCursor(enabled);
						this.ui.setShowHardwareCursor(enabled);
					},
					onEditorPaddingXChange: (padding) => {
						this.settingsManager.setEditorPaddingX(padding);
						this.defaultEditor.setPaddingX(padding);
						if (this.editor !== this.defaultEditor && this.editor.setPaddingX !== undefined) {
							this.editor.setPaddingX(padding);
						}
					},
					onAutocompleteMaxVisibleChange: (maxVisible) => {
						this.settingsManager.setAutocompleteMaxVisible(maxVisible);
						this.defaultEditor.setAutocompleteMaxVisible(maxVisible);
						if (this.editor !== this.defaultEditor && this.editor.setAutocompleteMaxVisible !== undefined) {
							this.editor.setAutocompleteMaxVisible(maxVisible);
						}
					},
					onMaxConcurrentSubagentsChange: (value) => {
						if (!Number.isSafeInteger(value) || value < 0) {
							this.showError("Max concurrent subagents must be a non-negative whole number.");
							return false;
						}
						try {
							this.settingsManager.setMaxConcurrentSubagents(value);
							return true;
						} catch (error) {
							this.showError(error instanceof Error ? error.message : String(error));
							return false;
						}
					},
					onSubagentArbiterChange: (settings) => this.handleSubagentArbiterSettingsChange(settings),
					onAgentModelsChange: (agentName, models) => {
						const shadowedByProject = this.settingsManager.hasProjectAgentModelOverride(agentName);
						if (models.length > 0) {
							this.settingsManager.setAgentModelsForAgent(agentName, models);
						} else {
							this.settingsManager.removeAgentModelsForAgent(agentName);
						}
						if (shadowedByProject) {
							this.showWarning(
								`A project-level agentModels override for "${agentName}" (.dreb/settings.json) ` +
									"takes precedence — this change to global settings will have no effect. " +
									"Edit the project settings file to change it.",
							);
						}
					},
					onCancel: () => {
						done();
						this.ui.requestRender();
					},
				},
			);
			return { component: selector, focus: selector.getSettingsList() };
		});
	}

	private async handleModelCommand(searchTerm?: string): Promise<void> {
		if (!searchTerm) {
			this.showModelSelector();
			return;
		}

		const model = await this.findExactModelMatch(searchTerm);
		if (model) {
			try {
				await this.session.setModel(model);
				this.footer.invalidate();
				this.updateEditorBorderColor();
				this.showStatus(`Model: ${model.id}`);
				this.checkDaxnutsEasterEgg(model);
			} catch (error) {
				this.showError(error instanceof Error ? error.message : String(error));
			}
			return;
		}

		this.showModelSelector(searchTerm);
	}

	private async findExactModelMatch(searchTerm: string): Promise<Model<any> | undefined> {
		const models = await this.getModelCandidates();
		return findExactModelReferenceMatch(searchTerm, models);
	}

	private async getModelCandidates(): Promise<Model<any>[]> {
		if (this.session.scopedModels.length > 0) {
			return this.session.scopedModels.map((scoped) => scoped.model);
		}

		this.session.modelRegistry.refresh();
		try {
			return await this.session.modelRegistry.getAvailable();
		} catch {
			// Model registry unavailable — return empty list
			return [];
		}
	}

	/** Update the footer's available provider count from current model candidates */
	private async updateAvailableProviderCount(): Promise<void> {
		const models = await this.getModelCandidates();
		const uniqueProviders = new Set(models.map((m) => m.provider));
		this.footerDataProvider.setAvailableProviderCount(uniqueProviders.size);
	}

	private showModelSelector(initialSearchInput?: string): void {
		this.showSelector((done) => {
			const selector = new ModelSelectorComponent(
				this.ui,
				this.session.model,
				this.session.modelRegistry,
				this.session.scopedModels,
				async (model) => {
					try {
						await this.session.setModel(model);
						this.footer.invalidate();
						this.updateEditorBorderColor();
						done();
						this.showStatus(`Model: ${model.id}`);
						this.checkDaxnutsEasterEgg(model);
					} catch (error) {
						done();
						this.showError(error instanceof Error ? error.message : String(error));
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
				initialSearchInput,
			);
			return { component: selector, focus: selector };
		});
	}

	private async showModelsSelector(): Promise<void> {
		// Get all available models
		this.session.modelRegistry.refresh();
		const allModels = this.session.modelRegistry.getAvailable();

		if (allModels.length === 0) {
			this.showStatus("No models available");
			return;
		}

		// Check if session has scoped models (from previous session-only changes or CLI --models)
		const sessionScopedModels = this.session.scopedModels;
		const hasSessionScope = sessionScopedModels.length > 0;

		// Build enabled model IDs from session state or settings
		const enabledModelIds = new Set<string>();
		let hasFilter = false;

		if (hasSessionScope) {
			// Use current session's scoped models
			for (const sm of sessionScopedModels) {
				enabledModelIds.add(`${sm.model.provider}/${sm.model.id}`);
			}
			hasFilter = true;
		} else {
			// Fall back to settings
			const patterns = this.settingsManager.getEnabledModels();
			if (patterns !== undefined && patterns.length > 0) {
				hasFilter = true;
				const scopedModels = await resolveModelScope(patterns, this.session.modelRegistry);
				for (const sm of scopedModels) {
					enabledModelIds.add(`${sm.model.provider}/${sm.model.id}`);
				}
			}
		}

		// Track current enabled state (session-only until persisted)
		const currentEnabledIds = new Set(enabledModelIds);
		let currentHasFilter = hasFilter;

		// Helper to update session's scoped models (session-only, no persist)
		const updateSessionModels = async (enabledIds: Set<string>) => {
			if (enabledIds.size > 0 && enabledIds.size < allModels.length) {
				const newScopedModels = await resolveModelScope(Array.from(enabledIds), this.session.modelRegistry);
				this.session.setScopedModels(
					newScopedModels.map((sm) => ({
						model: sm.model,
						thinkingLevel: sm.thinkingLevel,
					})),
				);
			} else {
				// All enabled or none enabled = no filter
				this.session.setScopedModels([]);
			}
			await this.updateAvailableProviderCount();
			this.ui.requestRender();
		};

		this.showSelector((done) => {
			const selector = new ScopedModelsSelectorComponent(
				{
					allModels,
					enabledModelIds: currentEnabledIds,
					hasEnabledModelsFilter: currentHasFilter,
				},
				{
					onModelToggle: async (modelId, enabled) => {
						if (enabled) {
							currentEnabledIds.add(modelId);
						} else {
							currentEnabledIds.delete(modelId);
						}
						currentHasFilter = true;
						await updateSessionModels(currentEnabledIds);
					},
					onEnableAll: async (allModelIds) => {
						currentEnabledIds.clear();
						for (const id of allModelIds) {
							currentEnabledIds.add(id);
						}
						currentHasFilter = false;
						await updateSessionModels(currentEnabledIds);
					},
					onClearAll: async () => {
						currentEnabledIds.clear();
						currentHasFilter = true;
						await updateSessionModels(currentEnabledIds);
					},
					onToggleProvider: async (_provider, modelIds, enabled) => {
						for (const id of modelIds) {
							if (enabled) {
								currentEnabledIds.add(id);
							} else {
								currentEnabledIds.delete(id);
							}
						}
						currentHasFilter = true;
						await updateSessionModels(currentEnabledIds);
					},
					onPersist: (enabledIds) => {
						// Persist to settings
						const newPatterns =
							enabledIds.length === allModels.length
								? undefined // All enabled = clear filter
								: enabledIds;
						this.settingsManager.setEnabledModels(newPatterns);
						this.showStatus("Model selection saved to settings");
					},
					onCancel: () => {
						done();
						this.ui.requestRender();
					},
				},
			);
			return { component: selector, focus: selector };
		});
	}

	private showUserMessageSelector(): void {
		const messages = this.session.getForkableMessages();

		if (messages.length === 0) {
			this.showStatus("No messages to fork from");
			return;
		}

		// Every user or assistant message is a fork point. Assistant replies branch
		// so the answer is kept (continue from here); user messages rewind to before
		// the question and pre-fill the editor (re-ask).
		const items = messages.map((m) => ({ id: m.entryId, text: m.text, role: m.role }));

		this.showSelector((done) => {
			const selector = new UserMessageSelectorComponent(
				items,
				async (entryId) => {
					try {
						const result = await this.session.fork(entryId);
						if (result.cancelled) {
							// An extension vetoed the fork — tell the user rather than
							// silently dismissing the selector.
							done();
							this.showStatus("Fork cancelled — no new branch was created");
							return;
						}

						this.resetChatDisplay();
						// Assistant forks return empty text (nothing to re-ask); user forks
						// pre-fill the editor with the selected question.
						this.editor.setText(result.selectedText);
						done();
						this.showStatus("Branched to new session");
					} catch (err) {
						// Forking can throw (e.g. a stale entry or a filesystem error while
						// writing the branch). Surface it instead of crashing the TUI.
						done();
						this.showStatus(`Fork failed: ${err instanceof Error ? err.message : String(err)}`);
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
			);
			return { component: selector, focus: selector.getMessageList() };
		});
	}

	private showTreeSelector(initialSelectedId?: string): void {
		const tree = this.sessionManager.getTree();
		const realLeafId = this.sessionManager.getLeafId();
		const initialFilterMode = this.settingsManager.getTreeFilterMode();

		if (tree.length === 0) {
			this.showStatus("No entries in session");
			return;
		}

		this.showSelector((done) => {
			const selector = new TreeSelectorComponent(
				tree,
				realLeafId,
				this.ui.terminal.rows,
				async (entryId) => {
					// Selecting the current leaf is a no-op (already there)
					if (entryId === realLeafId) {
						done();
						this.showStatus("Already at this point");
						return;
					}

					// Ask about summarization
					done(); // Close selector first

					// Loop until user makes a complete choice or cancels to tree
					let wantsSummary = false;
					let customInstructions: string | undefined;

					// Check if we should skip the prompt (user preference to always default to no summary)
					if (!this.settingsManager.getBranchSummarySkipPrompt()) {
						while (true) {
							const summaryChoice = await this.showExtensionSelector("Summarize branch?", [
								"No summary",
								"Summarize",
								"Summarize with custom prompt",
							]);

							if (summaryChoice === undefined) {
								// User pressed escape - re-show tree selector with same selection
								this.showTreeSelector(entryId);
								return;
							}

							wantsSummary = summaryChoice !== "No summary";

							if (summaryChoice === "Summarize with custom prompt") {
								customInstructions = await this.showExtensionEditor("Custom summarization instructions");
								if (customInstructions === undefined) {
									// User cancelled - loop back to summary selector
									continue;
								}
							}

							// User made a complete choice
							break;
						}
					}

					// Set up escape handler and inline loader if summarizing
					let summaryLoader: InlineStatusHandle | undefined;
					const originalOnEscape = this.defaultEditor.onEscape;

					if (wantsSummary) {
						this.defaultEditor.onEscape = () => {
							this.session.abortBranchSummary();
						};
						this.chatContainer.addChild(new Spacer(1));
						summaryLoader = this.startInlineLoader(
							"branchSummary",
							`Summarizing branch... (${keyText("app.interrupt")} to cancel)`,
						);
					}

					try {
						const result = await this.session.navigateTree(entryId, {
							summarize: wantsSummary,
							customInstructions,
						});

						if (result.aborted) {
							// Summarization aborted - re-show tree selector with same selection
							this.showStatus("Branch summarization cancelled");
							this.showTreeSelector(entryId);
							return;
						}
						if (result.cancelled) {
							this.showStatus("Navigation cancelled");
							return;
						}

						// Update UI
						this.resetChatDisplay();
						if (result.editorText && !this.editor.getText().trim()) {
							this.editor.setText(result.editorText);
						}
						this.showStatus("Navigated to selected point");
					} catch (error) {
						this.showError(error instanceof Error ? error.message : String(error));
					} finally {
						if (summaryLoader) {
							summaryLoader.stop();
							this.statusContainer.clear();
						}
						this.defaultEditor.onEscape = originalOnEscape;
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
				(entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
					this.ui.requestRender();
				},
				initialSelectedId,
				initialFilterMode,
			);
			return { component: selector, focus: selector };
		});
	}

	private showSessionSelector(): void {
		this.showSelector((done) => {
			const selector = new SessionSelectorComponent(
				(onProgress) =>
					SessionManager.list(this.sessionManager.getCwd(), this.sessionManager.getSessionDir(), onProgress),
				SessionManager.listAll,
				async (sessionPath) => {
					done();
					await this.handleResumeSession(sessionPath);
				},
				() => {
					done();
					this.ui.requestRender();
				},
				() => {
					void this.shutdown();
				},
				() => this.ui.requestRender(),
				{
					renameSession: async (sessionFilePath: string, nextName: string | undefined) => {
						const next = (nextName ?? "").trim();
						if (!next) return;
						const mgr = SessionManager.open(sessionFilePath);
						mgr.appendSessionInfo(next);
					},
					showRenameHint: true,
					keybindings: this.keybindings,
				},

				this.sessionManager.getSessionFile(),
			);
			return { component: selector, focus: selector };
		});
	}

	private async handleResumeSession(sessionPath: string): Promise<void> {
		// Stop inline working indicator/status loader
		this.stopAllInlineStatus();
		this.statusContainer.clear();

		// Clear UI state
		this.editor.setGhostText?.(null);
		this.pendingMessagesContainer.clear();
		this.compactionQueuedMessages = [];
		this.streamingComponent = undefined;
		this.streamingMessage = undefined;
		this.pendingTools.clear();

		// Switch session via AgentSession (emits extension session events)
		await this.session.switchSession(sessionPath);
		await this.footerDataProvider.refreshDailyCost();

		// Clear and re-render the chat
		this.resetChatDisplay();
		this.showStatus("Resumed session");
	}

	private async showOAuthSelector(mode: "login" | "logout"): Promise<void> {
		if (mode === "logout") {
			const providers = this.session.modelRegistry.authStorage.list();
			const loggedInProviders = providers.filter(
				(p) => this.session.modelRegistry.authStorage.get(p)?.type === "oauth",
			);
			if (loggedInProviders.length === 0) {
				this.showStatus("No OAuth providers logged in. Use /login first.");
				return;
			}
		}

		this.showSelector((done) => {
			const selector = new OAuthSelectorComponent(
				mode,
				this.session.modelRegistry.authStorage,
				async (providerId: string) => {
					done();

					if (mode === "login") {
						await this.showLoginDialog(providerId);
					} else {
						// Logout flow
						const providerInfo = this.session.modelRegistry.authStorage
							.getOAuthProviders()
							.find((p) => p.id === providerId);
						const providerName = providerInfo?.name || providerId;

						try {
							this.session.modelRegistry.authStorage.logout(providerId);
							this.session.modelRegistry.refresh();
							await this.updateAvailableProviderCount();
							this.showStatus(`Logged out of ${providerName}`);
						} catch (error: unknown) {
							this.showError(`Logout failed: ${error instanceof Error ? error.message : String(error)}`);
						}
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
			);
			return { component: selector, focus: selector };
		});
	}

	private async showLoginDialog(providerId: string): Promise<void> {
		const providerInfo = this.session.modelRegistry.authStorage.getOAuthProviders().find((p) => p.id === providerId);
		const providerName = providerInfo?.name || providerId;

		// Providers that use callback servers (can paste redirect URL)
		const usesCallbackServer = providerInfo?.usesCallbackServer ?? false;

		// Create login dialog component
		const dialog = new LoginDialogComponent(this.ui, providerId, (_success, _message) => {
			// Completion handled below
		});

		// Show dialog in editor container
		this.editorContainer.clear();
		this.editorContainer.addChild(dialog);
		this.ui.setFocus(dialog);
		this.ui.requestRender();

		// Promise for manual code input (racing with callback server)
		let manualCodeResolve: ((code: string) => void) | undefined;
		let manualCodeReject: ((err: Error) => void) | undefined;
		const manualCodePromise = new Promise<string>((resolve, reject) => {
			manualCodeResolve = resolve;
			manualCodeReject = reject;
		});

		// Restore editor helper
		const restoreEditor = () => {
			this.restoreEditorComponent();
		};

		try {
			await this.session.modelRegistry.authStorage.login(providerId as OAuthProviderId, {
				onAuth: (info: { url: string; instructions?: string }) => {
					dialog.showAuth(info.url, info.instructions);

					if (usesCallbackServer) {
						// Show input for manual paste, racing with callback
						dialog
							.showManualInput("Paste redirect URL below, or complete login in browser:")
							.then((value) => {
								if (value && manualCodeResolve) {
									manualCodeResolve(value);
									manualCodeResolve = undefined;
								}
							})
							.catch(() => {
								if (manualCodeReject) {
									manualCodeReject(new Error("Login cancelled"));
									manualCodeReject = undefined;
								}
							});
					} else if (providerId === "github-copilot") {
						// GitHub Copilot polls after onAuth
						dialog.showWaiting("Waiting for browser authentication...");
					}
					// For Anthropic: onPrompt is called immediately after
				},

				onPrompt: async (prompt: { message: string; placeholder?: string }) => {
					return dialog.showPrompt(prompt.message, prompt.placeholder);
				},

				onProgress: (message: string) => {
					dialog.showProgress(message);
				},

				onManualCodeInput: () => manualCodePromise,

				signal: dialog.signal,
			});

			// Success
			restoreEditor();
			this.session.modelRegistry.refresh();
			await this.updateAvailableProviderCount();
			this.showStatus(`Logged in to ${providerName}. Credentials saved to ${getAuthPath()}`);
		} catch (error: unknown) {
			restoreEditor();
			const errorMsg = error instanceof Error ? error.message : String(error);
			if (errorMsg !== "Login cancelled") {
				this.showError(`Failed to login to ${providerName}: ${errorMsg}`);
			}
		}
	}

	// =========================================================================
	// Command handlers
	// =========================================================================

	private async handleReloadCommand(): Promise<void> {
		if (this.session.isStreaming) {
			this.showWarning("Wait for the current response to finish before reloading.");
			return;
		}
		if (this.session.isCompacting) {
			this.showWarning("Wait for compaction to finish before reloading.");
			return;
		}

		this.resetExtensionUI();

		const loader = new BorderedLoader(
			this.ui,
			theme,
			"Reloading keybindings, extensions, skills, prompts, themes...",
			{
				cancellable: false,
			},
		);
		const previousEditor = this.editor;
		this.editorContainer.clear();
		this.editorContainer.addChild(loader);
		this.ui.setFocus(loader);
		this.ui.requestRender();

		const dismissLoader = (editor: Component) => {
			loader.dispose();
			this.restoreEditorComponent(editor);
		};

		try {
			await this.session.reload();
			this.keybindings.reload();
			setRegisteredThemes(this.session.resourceLoader.getThemes().themes);
			this.hideThinkingBlock = this.settingsManager.getHideThinkingBlock();
			const themeName = this.settingsManager.getTheme();
			const themeResult = themeName ? setTheme(themeName, true) : { success: true };
			if (!themeResult.success) {
				this.showError(`Failed to load theme "${themeName}": ${themeResult.error}\nFell back to dark theme.`);
			}
			const editorPaddingX = this.settingsManager.getEditorPaddingX();
			const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
			this.defaultEditor.setPaddingX(editorPaddingX);
			this.defaultEditor.setAutocompleteMaxVisible(autocompleteMaxVisible);
			if (this.editor !== this.defaultEditor) {
				this.editor.setPaddingX?.(editorPaddingX);
				this.editor.setAutocompleteMaxVisible?.(autocompleteMaxVisible);
			}
			this.ui.setShowHardwareCursor(this.settingsManager.getShowHardwareCursor());
			this.setupAutocomplete(this.fdPath);
			const runner = this.session.extensionRunner;
			if (runner) {
				this.setupExtensionShortcuts(runner);
			}
			this.rebuildChatFromMessages();
			this.tryCommitPrefix();
			// dismissLoader() restores the editor and calls recommitAll(), which
			// repaints the rebuilt committed content — no separate recommit needed.
			dismissLoader(this.editor as Component);
			this.showLoadedResources({
				force: false,
				showDiagnosticsWhenQuiet: true,
			});
			const modelsJsonError = this.session.modelRegistry.getError();
			if (modelsJsonError) {
				this.showError(`models.json error: ${modelsJsonError}`);
			}
			this.showStatus("Reloaded keybindings, extensions, skills, prompts, themes");
		} catch (error) {
			dismissLoader(previousEditor as Component);
			this.showError(`Reload failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private async handleExportCommand(text: string): Promise<void> {
		const parts = text.split(/\s+/);
		const outputPath = parts.length > 1 ? parts[1] : undefined;

		try {
			if (outputPath?.endsWith(".jsonl")) {
				const filePath = this.session.exportToJsonl(outputPath);
				this.showStatus(`Session exported to: ${filePath}`);
			} else {
				const filePath = await this.session.exportToHtml(outputPath);
				this.showStatus(`Session exported to: ${filePath}`);
			}
		} catch (error: unknown) {
			this.showError(`Failed to export session: ${error instanceof Error ? error.message : "Unknown error"}`);
		}
	}

	private async handleImportCommand(text: string): Promise<void> {
		const parts = text.split(/\s+/);
		if (parts.length < 2 || !parts[1]) {
			this.showError("Usage: /import <path.jsonl>");
			return;
		}
		const inputPath = parts[1];

		const confirmed = await this.showExtensionConfirm("Import session", `Replace current session with ${inputPath}?`);
		if (!confirmed) {
			this.showStatus("Import cancelled");
			return;
		}

		try {
			// Stop inline working indicator/status loader
			this.stopAllInlineStatus();
			this.statusContainer.clear();

			// Clear UI state
			this.pendingMessagesContainer.clear();
			this.compactionQueuedMessages = [];
			this.streamingComponent = undefined;
			this.streamingMessage = undefined;
			this.pendingTools.clear();

			const success = await this.session.importFromJsonl(inputPath);
			if (!success) {
				this.showWarning("Import cancelled");
				return;
			}

			// Clear and re-render the chat
			this.resetChatDisplay();
			this.showStatus(`Session imported from: ${inputPath}`);
		} catch (error: unknown) {
			this.showError(`Failed to import session: ${error instanceof Error ? error.message : "Unknown error"}`);
		}
	}

	private async handleCopyCommand(): Promise<void> {
		this.showCopySelector();
	}

	private showCopySelector(): void {
		const messages = this.session.messages;

		if (messages.length === 0) {
			this.showStatus("No messages to copy");
			return;
		}

		// Build items from session messages. Each assistant message that carries
		// thinking gets an extra "Thinking" row listed directly ABOVE its message
		// (matching the TUI's thinking-above-answer presentation), so when both are
		// selected the reasoning lands at the top of the combined copy.
		const items: CopyMessageItem[] = [];
		for (const msg of messages) {
			const thinking = extractThinkingText(msg);
			if (thinking) {
				items.push({
					roleLabel: "Thinking",
					preview: toSingleLinePreview(thinking),
					text: thinking,
				});
			}
			items.push({
				roleLabel: getMessageRoleLabel(msg),
				preview: getMessagePreview(msg),
				text: extractCopyableText(msg),
			});
		}

		// Hide buddy while selector is open to free vertical space
		const hadBuddy = this.buddyComponent !== null;
		if (hadBuddy) {
			this.widgetContainerBelow.clear();
			this.ui.requestRender();
		}

		// Calculate max visible items based on terminal height
		// Reserve lines for: header(4) + borders(2) + spacers(2) + scroll indicator(1) + footer(1) + padding(2) = ~12 lines overhead
		const terminalRows = this.ui.terminal.rows;
		const overhead = 12;
		const maxVisible = Math.max(3, Math.min(15, terminalRows - overhead));

		this.showSelector((done) => {
			const selector = new CopySelectorComponent(
				items,
				async (selectedPositions) => {
					done();
					// Restore buddy
					if (hadBuddy) this.renderWidgets();
					this.ui.requestRender();

					if (selectedPositions.length === 0) {
						this.showWarning("No messages selected");
						return;
					}

					// Extract pre-built text from selected rows in chronological (list) order
					const selectedTexts = selectedPositions.map((pos) => items[pos].text).filter((text) => text.length > 0);

					if (selectedTexts.length === 0) {
						this.showWarning("Selected messages have no copyable text");
						return;
					}

					const combined = selectedTexts.join("\n\n---\n\n");

					const result = await copyToClipboard(combined);
					const count = selectedTexts.length;
					if (result.method === "osc52") {
						this.showStatus(`Sent ${count} message${count === 1 ? "" : "s"} to terminal clipboard (OSC 52)`);
					} else {
						this.showStatus(`Copied ${count} message${count === 1 ? "" : "s"} to clipboard`);
					}
				},
				() => {
					done();
					// Restore buddy
					if (hadBuddy) this.renderWidgets();
					this.ui.requestRender();
				},
				maxVisible,
			);
			return { component: selector, focus: selector.getMessageList() };
		});
	}

	private handleNameCommand(text: string): void {
		const name = text.replace(/^\/name\s*/, "").trim();
		if (!name) {
			const currentName = this.sessionManager.getSessionName();
			if (currentName) {
				this.chatContainer.addChild(new Spacer(1));
				this.chatContainer.addChild(
					new Text(theme.fg("dim", `Session name: ${currentName}`), 1, 0, undefined, true),
				);
			} else {
				this.showWarning("Usage: /name <name>");
			}
			this.ui.requestRender();
			return;
		}

		this.sessionManager.appendSessionInfo(name);
		this.updateTerminalTitle();
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("dim", `Session name set: ${name}`), 1, 0, undefined, true));
		this.ui.requestRender();
	}

	private handleSessionCommand(): void {
		const stats = this.session.getSessionStats();
		const sessionName = this.sessionManager.getSessionName();

		let info = `${theme.bold("Session Info")}\n\n`;
		if (sessionName) {
			info += `${theme.fg("dim", "Name:")} ${sessionName}\n`;
		}
		info += `${theme.fg("dim", "File:")} ${stats.sessionFile ?? "In-memory"}\n`;
		info += `${theme.fg("dim", "ID:")} ${stats.sessionId}\n\n`;
		info += `${theme.bold("Messages")}\n`;
		info += `${theme.fg("dim", "User:")} ${stats.userMessages}\n`;
		info += `${theme.fg("dim", "Assistant:")} ${stats.assistantMessages}\n`;
		info += `${theme.fg("dim", "Tool Calls:")} ${stats.toolCalls}\n`;
		info += `${theme.fg("dim", "Tool Results:")} ${stats.toolResults}\n`;
		info += `${theme.fg("dim", "Total:")} ${stats.totalMessages}\n\n`;
		info += `${theme.bold("Tokens")}\n`;
		info += `${theme.fg("dim", "Input:")} ${stats.tokens.input.toLocaleString()}\n`;
		info += `${theme.fg("dim", "Output:")} ${stats.tokens.output.toLocaleString()}\n`;
		if (stats.tokens.cacheRead > 0) {
			info += `${theme.fg("dim", "Cache Read:")} ${stats.tokens.cacheRead.toLocaleString()}\n`;
		}
		if (stats.tokens.cacheWrite > 0) {
			info += `${theme.fg("dim", "Cache Write:")} ${stats.tokens.cacheWrite.toLocaleString()}\n`;
		}
		info += `${theme.fg("dim", "Total:")} ${stats.tokens.total.toLocaleString()}\n`;

		if (stats.cost > 0) {
			info += `\n${theme.bold("Cost")}\n`;
			info += `${theme.fg("dim", "Total:")} ${stats.cost.toFixed(4)}`;
		}

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(info, 1, 0, undefined, true));
		this.ui.requestRender();
	}

	/**
	 * Capitalize keybinding for display (e.g., "ctrl+c" -> "Ctrl+C").
	 */
	private capitalizeKey(key: string): string {
		return key
			.split("/")
			.map((k) =>
				k
					.split("+")
					.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
					.join("+"),
			)
			.join("/");
	}

	/**
	 * Get capitalized display string for an app keybinding action.
	 */
	private getAppKeyDisplay(action: AppKeybinding): string {
		return this.capitalizeKey(keyText(action));
	}

	/**
	 * Get capitalized display string for an editor keybinding action.
	 */
	private getEditorKeyDisplay(action: Keybinding): string {
		return this.capitalizeKey(keyText(action));
	}

	private handleHotkeysCommand(): void {
		// Navigation keybindings
		const cursorUp = this.getEditorKeyDisplay("tui.editor.cursorUp");
		const cursorDown = this.getEditorKeyDisplay("tui.editor.cursorDown");
		const cursorLeft = this.getEditorKeyDisplay("tui.editor.cursorLeft");
		const cursorRight = this.getEditorKeyDisplay("tui.editor.cursorRight");
		const cursorWordLeft = this.getEditorKeyDisplay("tui.editor.cursorWordLeft");
		const cursorWordRight = this.getEditorKeyDisplay("tui.editor.cursorWordRight");
		const cursorLineStart = this.getEditorKeyDisplay("tui.editor.cursorLineStart");
		const cursorLineEnd = this.getEditorKeyDisplay("tui.editor.cursorLineEnd");
		const jumpForward = this.getEditorKeyDisplay("tui.editor.jumpForward");
		const jumpBackward = this.getEditorKeyDisplay("tui.editor.jumpBackward");
		const pageUp = this.getEditorKeyDisplay("tui.editor.pageUp");
		const pageDown = this.getEditorKeyDisplay("tui.editor.pageDown");

		// Editing keybindings
		const submit = this.getEditorKeyDisplay("tui.input.submit");
		const newLine = this.getEditorKeyDisplay("tui.input.newLine");
		const deleteWordBackward = this.getEditorKeyDisplay("tui.editor.deleteWordBackward");
		const deleteWordForward = this.getEditorKeyDisplay("tui.editor.deleteWordForward");
		const deleteToLineStart = this.getEditorKeyDisplay("tui.editor.deleteToLineStart");
		const deleteToLineEnd = this.getEditorKeyDisplay("tui.editor.deleteToLineEnd");
		const yank = this.getEditorKeyDisplay("tui.editor.yank");
		const yankPop = this.getEditorKeyDisplay("tui.editor.yankPop");
		const undo = this.getEditorKeyDisplay("tui.editor.undo");
		const tab = this.getEditorKeyDisplay("tui.input.tab");

		// App keybindings
		const interrupt = this.getAppKeyDisplay("app.interrupt");
		const clear = this.getAppKeyDisplay("app.clear");
		const exit = this.getAppKeyDisplay("app.exit");
		const suspend = this.getAppKeyDisplay("app.suspend");
		const cycleThinkingLevel = this.getAppKeyDisplay("app.thinking.cycle");
		const cycleModelForward = this.getAppKeyDisplay("app.model.cycleForward");
		const selectModel = this.getAppKeyDisplay("app.model.select");
		const expandTools = this.getAppKeyDisplay("app.tools.expand");
		const toggleThinking = this.getAppKeyDisplay("app.thinking.toggle");
		const externalEditor = this.getAppKeyDisplay("app.editor.external");
		const cycleModelBackward = this.getAppKeyDisplay("app.model.cycleBackward");
		const followUp = this.getAppKeyDisplay("app.message.followUp");
		const dequeue = this.getAppKeyDisplay("app.message.dequeue");
		const pasteImage = this.getAppKeyDisplay("app.clipboard.pasteImage");

		let hotkeys = `
**Navigation**
| Key | Action |
|-----|--------|
| \`${cursorUp}\` / \`${cursorDown}\` / \`${cursorLeft}\` / \`${cursorRight}\` | Move cursor / browse history (Up when empty) |
| \`${cursorWordLeft}\` / \`${cursorWordRight}\` | Move by word |
| \`${cursorLineStart}\` | Start of line |
| \`${cursorLineEnd}\` | End of line |
| \`${jumpForward}\` | Jump forward to character |
| \`${jumpBackward}\` | Jump backward to character |
| \`${pageUp}\` / \`${pageDown}\` | Scroll by page |

**Editing**
| Key | Action |
|-----|--------|
| \`${submit}\` | Send message |
| \`${newLine}\` | New line${process.platform === "win32" ? " (Ctrl+Enter on Windows Terminal)" : ""} |
| \`${deleteWordBackward}\` | Delete word backwards |
| \`${deleteWordForward}\` | Delete word forwards |
| \`${deleteToLineStart}\` | Delete to start of line |
| \`${deleteToLineEnd}\` | Delete to end of line |
| \`${yank}\` | Paste the most-recently-deleted text |
| \`${yankPop}\` | Cycle through the deleted text after pasting |
| \`${undo}\` | Undo |

**Other**
| Key | Action |
|-----|--------|
| \`${tab}\` | Path completion / accept autocomplete |
| \`${interrupt}\` | Cancel autocomplete / abort streaming |
| \`${clear}\` | Clear editor (first) / exit (second) |
| \`${exit}\` | Exit (when editor is empty) |
| \`${suspend}\` | Suspend to background |
| \`${cycleThinkingLevel}\` | Cycle thinking level |
${cycleModelForward || cycleModelBackward ? `| \`${cycleModelForward}\` / \`${cycleModelBackward}\` | Cycle models |\n` : ""}${selectModel ? `| \`${selectModel}\` | Open model selector |\n` : ""}| \`${expandTools}\` | Toggle tool output expansion |
| \`${toggleThinking}\` | Toggle thinking block visibility |
| \`${externalEditor}\` | Edit message in external editor |
| \`${followUp}\` | Queue follow-up message |
| \`${dequeue}\` | Restore queued messages |
| \`${pasteImage}\` | Paste image from clipboard |
| \`/\` | Slash commands |
| \`!\` | Run bash command |
| \`!!\` | Run bash command (excluded from context) |
`;

		// Add extension-registered shortcuts
		const extensionRunner = this.session.extensionRunner;
		if (extensionRunner) {
			const shortcuts = extensionRunner.getShortcuts(this.keybindings.getEffectiveConfig());
			if (shortcuts.size > 0) {
				hotkeys += `
**Extensions**
| Key | Action |
|-----|--------|
`;
				for (const [key, shortcut] of shortcuts) {
					const description = shortcut.description ?? shortcut.extensionPath;
					const keyDisplay = key.replace(/\b\w/g, (c) => c.toUpperCase());
					hotkeys += `| \`${keyDisplay}\` | ${description} |\n`;
				}
			}
		}

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder());
		this.chatContainer.addChild(new Text(theme.bold(theme.fg("accent", "Keyboard Shortcuts")), 1, 0));
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(
			new Markdown(hotkeys.trim(), 1, 1, this.getMarkdownThemeWithSettings(), undefined, true),
		);
		this.chatContainer.addChild(new DynamicBorder());
		this.ui.requestRender();
	}

	private async handleClearCommand(): Promise<void> {
		// Stop inline working indicator/status loader
		this.stopAllInlineStatus();
		this.statusContainer.clear();

		// New session via session (emits extension session events)
		await this.session.newSession();
		await this.footerDataProvider.refreshDailyCost();

		// Clear UI state
		this.headerContainer.clear();
		this.committedChatContainer.clear();
		this.chatContainer.clear();
		this.pendingMessagesContainer.clear();
		this.compactionQueuedMessages = [];
		this.streamingComponent = undefined;
		this.streamingMessage = undefined;
		this.pendingTools.clear();

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(`${theme.fg("accent", "✓ New session started")}`, 1, 1));
		this.ui.recommitAll();
	}

	private handleDebugCommand(): void {
		const width = this.ui.terminal.columns;
		const height = this.ui.terminal.rows;
		const allLines = this.ui.render(width);

		const debugLogPath = getDebugLogPath();
		const debugData = [
			`Debug output at ${new Date().toISOString()}`,
			`Terminal: ${width}x${height}`,
			`Total lines: ${allLines.length}`,
			"",
			"=== All rendered lines with visible widths ===",
			...allLines.map((line, idx) => {
				const vw = visibleWidth(line);
				const escaped = JSON.stringify(line);
				return `[${idx}] (w=${vw}) ${escaped}`;
			}),
			"",
			"=== Agent messages (JSONL) ===",
			...this.session.messages.map((msg) => JSON.stringify(msg)),
			"",
		].join("\n");

		fs.mkdirSync(path.dirname(debugLogPath), { recursive: true });
		fs.writeFileSync(debugLogPath, debugData);

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(
			new Text(
				`${theme.fg("accent", "✓ Debug log written")}\n${theme.fg("muted", debugLogPath)}`,
				1,
				1,
				undefined,
				true,
			),
		);
		this.ui.requestRender();
	}

	private handleArminSaysHi(): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new ArminComponent(this.ui));
		this.ui.requestRender();
	}

	private handleDaxnuts(): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DaxnutsComponent(this.ui));
		this.ui.requestRender();
	}

	private checkDaxnutsEasterEgg(model: { provider: string; id: string }): void {
		if (model.provider === "opencode" && model.id.toLowerCase().includes("kimi-k2.5")) {
			this.handleDaxnuts();
		}
	}

	private async handleBashCommand(command: string, excludeFromContext = false): Promise<void> {
		const extensionRunner = this.session.extensionRunner;

		// Emit user_bash event to let extensions intercept
		const eventResult = extensionRunner
			? await extensionRunner.emitUserBash({
					type: "user_bash",
					command,
					excludeFromContext,
					cwd: process.cwd(),
				})
			: undefined;

		// If extension returned a full result, use it directly
		if (eventResult?.result) {
			const result = eventResult.result;

			// Create UI component for display
			this.bashComponent = new BashExecutionComponent(command, this.ui, excludeFromContext);
			if (this.session.isStreaming) {
				this.pendingMessagesContainer.addChild(this.bashComponent);
				this.pendingBashComponents.push(this.bashComponent);
			} else {
				this.chatContainer.addChild(this.bashComponent);
			}

			// Show output and complete
			if (result.output) {
				this.bashComponent.appendOutput(result.output);
			}
			this.bashComponent.setComplete(
				result.exitCode,
				result.cancelled,
				result.truncated ? ({ truncated: true, content: result.output } as TruncationResult) : undefined,
				result.fullOutputPath,
			);

			// Record the result in session
			this.session.recordBashResult(command, result, { excludeFromContext });
			this.bashComponent = undefined;
			this.ui.requestRender();
			return;
		}

		// Normal execution path (possibly with custom operations)
		const isDeferred = this.session.isStreaming;
		this.bashComponent = new BashExecutionComponent(command, this.ui, excludeFromContext);

		if (isDeferred) {
			// Show in pending area when agent is streaming
			this.pendingMessagesContainer.addChild(this.bashComponent);
			this.pendingBashComponents.push(this.bashComponent);
		} else {
			// Show in chat immediately when agent is idle
			this.chatContainer.addChild(this.bashComponent);
		}
		this.ui.requestRender();

		try {
			const result = await this.session.executeBash(
				command,
				(chunk) => {
					if (this.bashComponent) {
						this.bashComponent.appendOutput(chunk);
						this.ui.requestRender();
					}
				},
				{ excludeFromContext, operations: eventResult?.operations },
			);

			if (this.bashComponent) {
				this.bashComponent.setComplete(
					result.exitCode,
					result.cancelled,
					result.truncated ? ({ truncated: true, content: result.output } as TruncationResult) : undefined,
					result.fullOutputPath,
				);
			}
		} catch (error) {
			if (this.bashComponent) {
				this.bashComponent.setComplete(undefined, false);
			}
			this.showError(`Bash command failed: ${error instanceof Error ? error.message : "Unknown error"}`);
		}

		this.bashComponent = undefined;
		this.ui.requestRender();
	}

	// =========================================================================
	// Dream (memory consolidation) handler
	// =========================================================================

	private async handleDreamCommand(text: string): Promise<void> {
		const command = parseDreamCommand(text);

		switch (command.type) {
			case "showBackup": {
				const archivePath = this.settingsManager.getDreamArchivePath();
				this.showStatus(`Dream backup path: ${archivePath}`);
				return;
			}
			case "setBackup": {
				try {
					const absolutePath = resolveToCwd(command.path, process.cwd());
					const context = await resolveDreamContext(this.settingsManager);
					const allMemoryDirs = [
						context.globalMemoryDir,
						...context.projectMemoryDirs,
						...context.claudeMemoryDirs,
					];
					validateArchivePath(absolutePath, allMemoryDirs);
					this.settingsManager.setDreamArchivePath(absolutePath);
					this.showStatus(`Dream backup path set to: ${absolutePath}`);
				} catch (error) {
					this.showError(`Invalid backup path: ${error instanceof Error ? error.message : String(error)}`);
				}
				return;
			}
			case "run": {
				await this.executeDream();
				return;
			}
		}
	}

	private async executeDream(): Promise<void> {
		// Stop any existing inline working indicator/status loader
		this.stopAllInlineStatus();
		this.statusContainer.clear();

		let releaseLock: (() => void) | undefined;
		let dreamContext: Awaited<ReturnType<typeof resolveDreamContext>> | undefined;

		// Override escape to cancel
		const originalOnEscape = this.defaultEditor.onEscape;
		this.defaultEditor.onEscape = () => {
			// User pressed escape — abort the dream
			this.session.abort();
		};

		// Show loading spinner inside the editor line so start/end is constant-height.
		this.chatContainer.addChild(new Spacer(1));
		const cancelHint = `(${keyText("app.interrupt")} to cancel)`;
		const dreamLoader = this.startInlineLoader("dream", `Dreaming... ${cancelHint}`);

		try {
			// Acquire lock
			try {
				releaseLock = await acquireDreamLock();
			} catch (error) {
				this.showError(`Cannot start dream: ${error instanceof Error ? error.message : String(error)}`);
				return;
			}

			// Resolve context
			dreamContext = await resolveDreamContext(this.settingsManager);

			// Validate archive path
			try {
				const allMemoryDirs = [
					dreamContext.globalMemoryDir,
					...dreamContext.projectMemoryDirs,
					...dreamContext.claudeMemoryDirs,
				];
				validateArchivePath(dreamContext.archivePath, allMemoryDirs);
			} catch (error) {
				this.showError(`Invalid archive path: ${error instanceof Error ? error.message : String(error)}`);
				return;
			}

			// Perform backup
			let backupResult: Awaited<ReturnType<typeof performDreamBackup>>;
			try {
				backupResult = await performDreamBackup(dreamContext);
				if (!backupResult.verified) {
					this.showError(
						`Backup verification failed — aborting to protect your data. Check backup at: ${backupResult.backupPath}`,
					);
					return;
				}
			} catch (error) {
				this.showError(`Backup failed: ${error instanceof Error ? error.message : String(error)}`);
				return;
			}

			// Update loader text
			dreamLoader.setText(`Consolidating memories... ${cancelHint}`);

			// Build prompt and inject into session
			const prompt = buildDreamPrompt(dreamContext, backupResult);
			await this.session.prompt(prompt);

			// Post-consolidation: validate links
			const allMemoryDirs = [dreamContext.globalMemoryDir, ...dreamContext.projectMemoryDirs];
			const linkResult = validateMemoryLinks(allMemoryDirs);
			if (!linkResult.valid) {
				const broken = linkResult.brokenLinks.map((l) => `  ${l.indexFile}: ${l.pointer} → ${l.target}`).join("\n");
				this.showWarning(`Broken memory links detected:\n${broken}`);
			}

			// Prune old backups
			await pruneOldBackups(dreamContext.archivePath);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.showError(`Dream failed: ${message}`);
		} finally {
			// Always clean up
			dreamLoader.stop();
			this.statusContainer.clear();
			this.defaultEditor.onEscape = originalOnEscape;
			if (releaseLock) {
				try {
					releaseLock();
				} catch {
					/* ignore release errors */
				}
			}
			// Clean up temp dirs on abort/crash too
			if (dreamContext) {
				cleanupDreamTmpDirs([dreamContext.globalMemoryDir, ...dreamContext.projectMemoryDirs]);
			}
		}
	}

	private async handleCompactCommand(customInstructions?: string): Promise<void> {
		const entries = this.sessionManager.getEntries();
		const messageCount = entries.filter((e) => e.type === "message").length;

		if (messageCount < 2) {
			this.showWarning("Nothing to compact (no messages yet)");
			return;
		}

		await this.executeCompaction(customInstructions, false);
	}

	private async executeCompaction(customInstructions?: string, isAuto = false): Promise<CompactionResult | undefined> {
		// Stop inline working indicator/status loader
		this.stopAllInlineStatus();
		this.statusContainer.clear();

		// Set up escape handler during compaction
		const originalOnEscape = this.defaultEditor.onEscape;
		this.defaultEditor.onEscape = () => {
			this.session.abortCompaction();
		};

		// Show compacting status inside the editor line so start/end is constant-height.
		this.chatContainer.addChild(new Spacer(1));
		const cancelHint = `(${keyText("app.interrupt")} to cancel)`;
		const label = isAuto ? `Auto-compacting context... ${cancelHint}` : `Compacting context... ${cancelHint}`;
		const compactingLoader = this.startInlineLoader("compaction", label);

		let result: CompactionResult | undefined;

		try {
			result = await this.session.compact(customInstructions);

			// Rebuild UI
			this.rebuildChatFromMessages();
			this.tryCommitPrefix();
			this.ui.recommitAll();

			// Add compaction component at bottom so user sees it without scrolling
			const msg = createCompactionSummaryMessage(result.summary, result.tokensBefore, new Date().toISOString());
			this.addMessageToChat(msg);

			this.footer.invalidate();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (message === "Compaction cancelled" || (error instanceof Error && error.name === "AbortError")) {
				this.showError("Compaction cancelled");
			} else {
				this.showError(`Compaction failed: ${message}`);
			}
		} finally {
			compactingLoader.stop();
			this.statusContainer.clear();
			this.defaultEditor.onEscape = originalOnEscape;
		}
		void this.flushCompactionQueue({ willRetry: false });
		return result;
	}

	// =========================================================================
	// Buddy companion handlers
	// =========================================================================

	private async handleBuddyCommand(subcommand: string): Promise<void> {
		try {
			// Show "hatching/rerolling..." animation BEFORE the LLM call
			// so the user sees feedback while waiting
			const needsAnimation = subcommand === "reroll" || subcommand === "";
			let finishAnimation: (() => void) | undefined;
			if (needsAnimation) {
				finishAnimation = this.startHatchAnimation(subcommand === "reroll" ? "reroll" : "hatch");
			}

			const result = await this.buddyController.handleCommand(subcommand);

			// Stop animation before showing the result
			finishAnimation?.();

			switch (result.type) {
				case "pet": {
					this.buddyComponent?.pet();
					this.ui.requestRender();
					break;
				}
				case "reroll": {
					await this.playHatchAnimation();
					await this.mountAndRevealBuddy(result.state);
					this.ui.requestRender();
					break;
				}
				case "stats": {
					this.showBuddyStatsPanel(result.state);
					break;
				}
				case "off": {
					this.removeBuddy();
					this.chatContainer.addChild(new Spacer(1));
					this.chatContainer.addChild(
						new Text(theme.fg("muted", "Buddy hidden. Use /buddy to bring them back."), 1, 0, undefined, true),
					);
					this.ui.requestRender();
					break;
				}
				case "hatch": {
					await this.playHatchAnimation();
					await this.mountAndRevealBuddy(result.state);
					break;
				}
				case "show": {
					await this.mountAndRevealBuddy(result.state);
					break;
				}
				case "model": {
					this.chatContainer.addChild(new Spacer(1));
					this.chatContainer.addChild(new Text(result.message, 1, 0, undefined, true));
					this.ui.requestRender();
					break;
				}
				case "warning": {
					this.showWarning(result.message);
					break;
				}
				case "error": {
					this.showError(result.message);
					break;
				}
			}
		} catch (err) {
			this.showError(`Buddy error: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	/** Mount buddy, show stats panel, and check Ollama availability */
	private async mountAndRevealBuddy(state: import("../../core/buddy/buddy-types.js").BuddyState): Promise<void> {
		this.mountBuddy(state);
		this.showBuddyStatsPanel(state);
		await this.checkAndWarnOllama();
	}

	/**
	 * Load the persisted buddy at startup and mount it only if it is visible.
	 * A buddy hidden via `/buddy off` is still loaded by start() (disabled) so
	 * context/idle wiring stays intact, but it must not be re-mounted on screen
	 * in a new session — that is the regression fixed for #243. Extracted into a
	 * standalone method so the mount-gate decision is directly unit-testable.
	 */
	private mountExistingBuddyIfVisible(): void {
		const existingBuddy = this.buddyController.start();
		if (existingBuddy && !existingBuddy.hidden) {
			this.mountBuddy(existingBuddy);
		}
	}

	private syncBuddyWidget(visible: boolean): void {
		// Another concurrent dreb instance toggled the buddy via /buddy off
		// or /buddy. Converge this TUI's widget to the persisted state.
		if (visible) {
			const state = this.buddyController.manager.getState() ?? this.buddyController.manager.load();
			if (state) this.mountBuddy(state);
		} else {
			this.removeBuddy();
		}
		this.ui.requestRender();
	}

	private mountBuddy(state: import("../../core/buddy/buddy-types.js").BuddyState): void {
		// Remove existing if any
		this.removeBuddy();

		this.buddyComponent = new BuddyComponent(this.ui, state);
		this.extensionWidgetsBelow.set("__buddy__", this.buddyComponent);
		this.renderWidgets();
	}

	private removeBuddy(): void {
		if (this.buddyComponent) {
			this.buddyComponent.dispose();
			this.buddyComponent = null;
		}
		this.extensionWidgetsBelow.delete("__buddy__");
		this.renderWidgets();
	}

	private showBuddyStatsPanel(state: import("../../core/buddy/buddy-types.js").BuddyState): void {
		this.chatContainer.addChild(new Spacer(1));

		const shinyMark = state.shiny ? " ✨ SHINY!" : "";
		const header = theme.fg("accent", `╭─ ${state.name} ${shinyMark} ─────────────────────────╮`);
		const footer = theme.fg("accent", `╰──────────────────────────────────╯`);

		const statLines = (Object.values(Stat) as Stat[]).map((s) => {
			const val = state.stats[s];
			const filled = Math.round(val / 10);
			const empty = 10 - filled;
			const bar = "█".repeat(filled) + "░".repeat(empty);
			const color: "success" | "warning" | "error" = val >= 70 ? "success" : val >= 40 ? "warning" : "error";
			return theme.fg("muted", `│ ${s.padEnd(12)}`) + theme.fg(color, bar) + theme.fg("muted", " │");
		});

		const personality = state.personality.replace(/\n/g, " ");
		const backstory = state.backstory.replace(/\n/g, " ");
		const lines = [
			header,
			theme.fg("muted", `│ Species:    `) + theme.bold(state.species),
			theme.fg("muted", `│ Rarity:     `) + theme.fg(this.rarityColor(state.rarity), state.rarity),
			theme.fg("muted", `│ Eyes:       ${state.eyeStyle}  Hat: ${state.hat || "none"}`),
			theme.fg(
				"muted",
				`│ Hatched:    ${state.hatchedAt ? new Date(state.hatchedAt).toLocaleDateString() : "unknown"}`,
			),
			theme.fg("muted", `│ Re-rolls:   ${state.rerollCount}`),
			"│",
			theme.fg("muted", "│ Stats:"),
			...statLines,
			"│",
			theme.fg("muted", `│ Personality: ${personality}`),
			theme.fg("muted", `│ Backstory:  ${backstory}`),
			footer,
		].join("\n");

		this.chatContainer.addChild(new Text(lines, 1, 0));
		this.ui.requestRender();
	}

	private rarityColor(rarity: Rarity): "muted" | "success" | "accent" | "warning" | "error" {
		switch (rarity) {
			case Rarity.COMMON:
				return "muted";
			case Rarity.UNCOMMON:
				return "success";
			case Rarity.RARE:
				return "accent";
			case Rarity.EPIC:
				return "warning";
			case Rarity.LEGENDARY:
				return "error";
		}
	}

	/** Check Ollama availability and show a warning if unavailable */
	private async checkAndWarnOllama(): Promise<void> {
		const status = await checkOllama();
		if (!status.available) {
			this.chatContainer.addChild(
				new Text(
					theme.fg(
						"warning",
						"⚠️ Buddy reactions require Ollama. Install it at https://ollama.com then pull a model.",
					),
					1,
					0,
					undefined,
					true,
				),
			);
			return;
		}
		const nudge = this.buddyController.getModelNudge();
		if (nudge) {
			this.chatContainer.addChild(new Text(theme.fg("warning", `⚠️ ${nudge}`), 1, 0, undefined, true));
		}
	}

	private async playHatchAnimation(): Promise<void> {
		return new Promise((resolve) => {
			// Frame 1: egg
			this.chatContainer.addChild(new Text(theme.fg("accent", "🥚 ..."), 1, 0));
			this.ui.requestRender();

			setTimeout(() => {
				// Frame 2: cracking
				this.chatContainer.addChild(new Text(theme.fg("accent", "🥚 *crack*"), 1, 0));
				this.ui.requestRender();

				setTimeout(() => {
					resolve();
				}, 1000);
			}, 1000);
		});
	}

	/** Start hatch/reroll animation — returns a cleanup function to stop it */
	private startHatchAnimation(kind: "hatch" | "reroll"): () => void {
		const label = kind === "reroll" ? "rerolling..." : "hatching...";
		const frames = [
			theme.fg("accent", `🥚 ${label}`),
			theme.fg("accent", `🥚 *crack* ${label}`),
			theme.fg("warning", `✨ almost...`),
		];

		let frame = 0;
		const text = new Text(frames[0], 1, 0);
		this.chatContainer.addChild(text);
		this.ui.requestRender();

		const interval = setInterval(() => {
			frame++;
			if (frame < frames.length) {
				text.setText(frames[frame]);
				this.ui.requestRender();
			}
		}, 1000);

		return () => {
			clearInterval(interval);
			// Remove the animation text — real result will replace it
			const idx = this.chatContainer.children.indexOf(text);
			if (idx !== -1) this.chatContainer.children.splice(idx, 1);
		};
	}

	stop(): void {
		this.buddyController.stop();
		this.stopAllInlineStatus();
		this.removeBuddy();
		this.clearExtensionTerminalInputListeners();
		this.footer.dispose();
		this.footerDataProvider.dispose();
		if (this.unsubscribe) {
			this.unsubscribe();
		}
		if (this.isInitialized) {
			restoreStderr();
			this.ui.stop();
			this.isInitialized = false;
		}
	}
}

/**
 * Build slash command entries for skills, filtering out non-user-invocable ones.
 *
 * Skills with `userInvocable: false` are hidden from the autocomplete menu
 * but remain invocable by the model via the skill tool and by the user via
 * manual `/skill:name` input (which goes through `_expandSkillCommand`).
 */
export function buildSkillSlashCommands(
	skills: import("../../core/skills.js").Skill[],
	formatDescription?: (
		description: string,
		sourceInfo: import("../../core/source-info.js").SourceInfo,
	) => string | undefined,
): SlashCommand[] {
	const commands: SlashCommand[] = [];
	for (const skill of skills) {
		if (!skill.userInvocable) continue;
		let description = formatDescription
			? (formatDescription(skill.description, skill.sourceInfo) ?? skill.description)
			: skill.description;
		if (skill.argumentHint) {
			description += ` (args: ${skill.argumentHint})`;
		}
		commands.push({
			name: `skill:${skill.name}`,
			description,
		});
	}
	return commands;
}
