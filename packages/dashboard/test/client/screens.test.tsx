// @vitest-environment jsdom
/**
 * Screen smoke tests — every shipped screen renders without throwing, with
 * both empty state and populated state where meaningful.
 */

import { marked } from "marked";
import { createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { render } from "solid-js/web/dist/web.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock the API module: screens fetch on mount; smoke tests must not hit a server.
vi.mock("../../src/client/api.js", () => ({
	dashboardImageUrl: (runtimeKey: string, id: string, variant: string, agentId?: string) => {
		if (!/^[0-9a-f]{64}$/.test(id) || !runtimeKey) return undefined;
		const base = agentId
			? `/api/runtimes/${encodeURIComponent(runtimeKey)}/subagents/${encodeURIComponent(agentId)}/images`
			: `/api/runtimes/${encodeURIComponent(runtimeKey)}/images`;
		return `${base}/${id}/${variant}`;
	},
	api: {
		auth: vi.fn(async () => ({ mode: "local", needsPairing: false })),
		automations: vi.fn(async () => ({ runs: [] })),
		stopAutomation: vi.fn(),
		automationTranscript: vi.fn(),
		extensionUiResponse: vi.fn(async () => ({ ok: true })),
		fleet: vi.fn(async () => ({ runtimes: [], diskSessions: [] })),
		sessions: vi.fn(async () => ({ sessions: [] })),
		resync: vi.fn(async () => ({ fleet: { runtimes: [], diskSessions: [] }, barrierSeq: 0 })),
		connectionDiagnostic: vi.fn(async () => ({ ok: true })),
		hydrate: vi.fn(async (key: string) => ({
			key,
			state: {
				sessionId: key,
				tasks: [],
				thinkingLevel: "off",
				isStreaming: false,
				isCompacting: false,
				steeringMode: "all",
				followUpMode: "all",
				autoCompactionEnabled: true,
				messageCount: 0,
				pendingMessageCount: 0,
			},
			messages: [],
			backgroundAgents: [],
			barrierSeq: 0,
		})),
		messages: vi.fn(async () => ({ messages: [] })),
		backgroundAgents: vi.fn(async () => ({ agents: [] })),
		subagentMessages: vi.fn(async () => ({
			agent: {
				agentId: "bg1",
				agentType: "Explore",
				taskSummary: "scan things",
				startedAt: new Date().toISOString(),
				status: "completed",
			},
			messages: [],
		})),
		subagentPending: vi.fn(async () => ({
			steeringMode: "one-at-a-time",
			pending: { steering: [], followUp: [] },
		})),
		steerSubagent: vi.fn(async () => ({ ok: true })),
		abortSubagent: vi.fn(async () => ({ ok: true })),
		models: vi.fn(async () => ({ models: [] })),
		settingsModels: vi.fn(async () => ({ models: [] })),
		agentTypes: vi.fn(async () => ({ agentTypes: [] })),
		stats: vi.fn(async () => ({
			sessionId: "s1",
			userMessages: 1,
			assistantMessages: 1,
			toolCalls: 0,
			toolResults: 0,
			totalMessages: 2,
			tokens: { input: 1200, output: 45000, cacheRead: 0, cacheWrite: 12, total: 46212 },
			cost: 0.42,
		})),
		performance: vi.fn(async () => ({ models: [] })),
		resources: vi.fn(async () => ({
			contextFiles: [],
			skills: [],
			extensions: [],
			promptTemplates: [],
			systemPromptPresent: false,
		})),
		commands: vi.fn(async () => ({ commands: [] })),
		branch: vi.fn(async () => ({ branch: null })),
		forkMessages: vi.fn(async () => ({ messages: [] })),
		fork: vi.fn(async () => ({ text: "", cancelled: false })),
		dailyCost: vi.fn(async () => ({ cost: 0.42, main: 0.42, subagent: 0 })),
		settings: vi.fn(async () => ({ defaultProvider: "anthropic", defaultModel: "m1" })),
		devices: vi.fn(async () => ({ devices: [] })),
		unpair: vi.fn(async () => ({ ok: true })),
		pairingCode: vi.fn(async () => ({ enabled: false })),
		pairingSettings: vi.fn(async () => ({ pairingTtlDays: 180 })),
		savePairingSettings: vi.fn(async (pairingTtlDays: number) => ({ pairingTtlDays })),
		version: vi.fn(async () => ({ version: "0.0.0-test" })),
		serverInfo: vi.fn(async () => ({
			version: "0.0.0-test",
			startedAt: new Date().toISOString(),
			supervised: false,
			restartable: true,
		})),
		restartServer: vi.fn(async () => ({ ok: true, restarting: true })),
		runtime: vi.fn(async (key: string) => ({
			key,
			cwd: "/home/test/project",
			state: {
				sessionId: key,
				thinkingLevel: "off",
				isStreaming: false,
				isCompacting: false,
				steeringMode: "all",
				followUpMode: "all",
				autoCompactionEnabled: true,
				messageCount: 0,
				pendingMessageCount: 0,
			},
			backgroundAgents: [],
			needsAttention: false,
			createdAt: new Date().toISOString(),
			lastActivity: new Date().toISOString(),
		})),
		places: vi.fn(async () => ({ places: [{ label: "home", path: "/home/test" }] })),
		memoryScopes: vi.fn(async () => ({
			scopes: [
				{ id: "global", kind: "global", label: "global", memoryDir: "/home/test/.dreb/memory", exists: true },
			],
		})),
		memoryListing: vi.fn(async () => ({
			scope: { id: "global", kind: "global", label: "global", memoryDir: "/home/test/.dreb/memory", exists: true },
			indexContent: "- [Entry](entry.md) — entry\n",
			indexRevision: "idx1",
			indexOverLimit: false,
			entries: [
				{
					file: "entry.md",
					metadata: { name: "Entry", description: "Test entry", type: "project" },
					modified: new Date().toISOString(),
					size: 64,
				},
			],
		})),
		memoryDocument: vi.fn(async (_scopeId: string, file: string) => ({
			kind: file === "MEMORY.md" ? "index" : "entry",
			file,
			content:
				file === "MEMORY.md"
					? "- [Entry](entry.md) — entry\n"
					: "---\nname: Entry\ndescription: Test entry\ntype: project\n---\n\nBody\n",
			revision: file === "MEMORY.md" ? "idx1" : "rev1",
			...(file === "MEMORY.md" ? {} : { metadata: { name: "Entry", description: "Test entry", type: "project" } }),
		})),
		saveMemoryDocument: vi.fn(async (_scopeId: string, file: string, content: string) => ({
			listing: {
				scope: {
					id: "global",
					kind: "global",
					label: "global",
					memoryDir: "/home/test/.dreb/memory",
					exists: true,
				},
				indexContent: file === "MEMORY.md" ? content : "- [Entry](entry.md) — entry\n",
				indexRevision: "idx2",
				indexOverLimit: false,
				entries: [],
			},
			document: { kind: file === "MEMORY.md" ? "index" : "entry", file, content, revision: "rev2" },
		})),
		deleteMemoryEntry: vi.fn(async () => ({
			listing: {
				scope: {
					id: "global",
					kind: "global",
					label: "global",
					memoryDir: "/home/test/.dreb/memory",
					exists: true,
				},
				indexContent: "",
				indexRevision: "idx3",
				indexOverLimit: false,
				entries: [],
			},
		})),
		upload: vi.fn(async (_dir: string, file: File) => ({
			path: `/home/test/project/.dreb-dashboard-uploads/${file.name}`,
		})),
		mkdir: vi.fn(async (dir: string, name: string) => ({ path: `${dir}/${name}` })),
		trustContextFolder: vi.fn(async (path: string) => ({
			evaluation: { canonicalTarget: path, state: "trusted-root", grantingRoot: path },
			settings: {},
			addedRoot: path,
		})),
		untrustContextFolder: vi.fn(async (path: string) => ({
			evaluation: { canonicalTarget: path, state: "untrusted" },
			settings: {},
			removedRoot: path,
		})),
		removeTrustedContextFolder: vi.fn(async (path: string) => ({
			settings: {},
			removedFolder: path,
		})),
		listFiles: vi.fn(async () => ({
			path: "/home/test",
			contextTrust: { canonicalTarget: "/home/test", state: "untrusted" },
			entries: [
				{ name: "src", type: "dir", size: 0, modified: new Date().toISOString() },
				{ name: "readme.md", type: "file", size: 1200, modified: new Date().toISOString() },
			],
		})),
		exportHtmlUrl: (key: string) => `/api/runtimes/${key}/export-html`,
		downloadUrl: (path: string) => `/api/files/download?path=${path}`,
		pair: vi.fn(async () => ({ device: { id: "d1" } })),
		pending: vi.fn(async () => ({ steering: [], followUp: [] })),
		dequeue: vi.fn(async () => ({ steering: [], followUp: [] })),
		prompt: vi.fn(async () => ({})),
		abort: vi.fn(async () => ({})),
		abortCompaction: vi.fn(async () => ({})),
		abortRetry: vi.fn(async () => ({})),
		setModel: vi.fn(async () => ({
			model: { provider: "test", id: "m1" },
			thinkingLevel: "off",
			availableThinkingLevels: ["off"],
			settingsRevision: 1,
		})),
		setThinking: vi.fn(async () => ({ ok: true, settingsRevision: 1 })),
		compact: vi.fn(async () => ({})),
		newSession: vi.fn(async () => ({ cancelled: false })),
		reload: vi.fn(async () => ({ ok: true })),
		dream: vi.fn(async () => ({ message: "Dream completed" })),
		importJsonl: vi.fn(async () => ({ cancelled: false })),
		rename: vi.fn(async () => ({ ok: true })),
		tree: vi.fn(async () => ({ roots: [], leafId: null })),
		navigateTree: vi.fn(async () => ({ cancelled: false })),
		runtimeSessions: vi.fn(async () => ({ sessions: [] })),
		resume: vi.fn(async () => ({ cancelled: false })),
		saveSettings: vi.fn(async (settings) => settings),
		deleteSession: vi.fn(async () => ({ ok: true })),
		renameDiskSession: vi.fn(async (_path: string, name: string) => ({ name })),
		generateSessionTitle: vi.fn(async () => ({ title: "Generated title" })),
		stopRuntime: vi.fn(async () => ({ ok: true })),
		createRuntime: vi.fn(async (cwd: string) => ({
			key: "new-key",
			cwd,
			state: {
				sessionId: "new",
				thinkingLevel: "off",
				isStreaming: false,
				isCompacting: false,
				steeringMode: "all",
				followUpMode: "all",
				autoCompactionEnabled: true,
				messageCount: 0,
				pendingMessageCount: 0,
			},
			backgroundAgents: [],
			needsAttention: false,
			createdAt: new Date().toISOString(),
			lastActivity: new Date().toISOString(),
		})),
	},
	connectEvents: vi.fn(() => () => {}),
}));

import { api, connectEvents, type EventStreamHandlers } from "../../src/client/api.js";
import { App } from "../../src/client/app.js";
import { ConnectionIndicator, Topbar } from "../../src/client/components/common.js";
import {
	TRANSCRIPT_WINDOW_SIZE,
	Transcript,
	type TranscriptRenderItem,
	transcriptRenderItems,
} from "../../src/client/components/transcript.js";
import { AutomateScreen } from "../../src/client/screens/automate.js";
import { FilesScreen } from "../../src/client/screens/files.js";
import { FleetScreen, fleetGroupKey } from "../../src/client/screens/fleet.js";
import { MemoriesScreen } from "../../src/client/screens/memories.js";
import { PairingScreen } from "../../src/client/screens/pairing.js";
import {
	formatPerformanceIndicator,
	formatTokens,
	performanceIndicatorForModel,
	SessionScreen,
} from "../../src/client/screens/session.js";
import { SettingsScreen } from "../../src/client/screens/settings.js";
import { SubagentScreen } from "../../src/client/screens/subagent.js";
import {
	__resetAppearanceForTests,
	COLOR_MODE_STORAGE_KEY,
	FONT_STORAGE_KEY,
	FONTS,
	type FontId,
	reloadAppearance,
	THEME_STORAGE_KEY,
} from "../../src/client/state/appearance.js";
import { evictComposerMemory, getComposerDraft } from "../../src/client/state/composer-memory.js";
import { DEFAULT_FLEET_SORT, FLEET_SORT_OPTIONS, type FleetSortKey } from "../../src/client/state/fleet-sorting.js";
import {
	FLEET_SORT_KEY,
	reloadFleetSortPreference,
	SESSION_SIDEBAR_COLLAPSED_KEY,
	setExpandThinking,
	setFleetSort,
	setImageDisplayMode,
	setSessionSidebarCollapsed,
} from "../../src/client/state/preferences.js";
import {
	applySessionEvent,
	createSessionViewState,
	type SessionViewState,
	type ToolEntry,
	type TranscriptEntry,
	type UserEntry,
} from "../../src/client/state/reducer.js";
import { createAppStore } from "../../src/client/state/store.js";
import type { AutomationRun } from "../../src/shared/automation.js";
import {
	type CommandDto,
	type FleetDto,
	MAX_TOTAL_IMAGE_BYTES,
	type PerformanceModelSummaryDto,
	type PerformanceStatsDto,
	type RuntimeInfoDto,
	type SessionInfoDto,
	type SettingsDto,
} from "../../src/shared/protocol.js";

const disposers: Array<() => void> = [];

function performanceSummary(
	overrides: {
		provider?: string;
		modelId?: string;
		rolling?: Partial<PerformanceModelSummaryDto["rolling"]>;
		delta?: Partial<PerformanceModelSummaryDto["delta"]>;
	} = {},
): PerformanceModelSummaryDto {
	return {
		provider: overrides.provider ?? "test",
		modelId: overrides.modelId ?? "test-model",
		rolling: { median: 41.8, mean: 43, count: 100, ...overrides.rolling },
		delta: {
			baselineMedian: 38,
			recentMedian: 41.8,
			percentDelta: 10,
			direction: "above",
			baselineCount: 200,
			recentCount: 10,
			...overrides.delta,
		},
	};
}

// jsdom lacks ResizeObserver; real browsers always have it. Install a no-op so
// the stick-to-bottom controller's observeContent() attaches quietly instead of
// logging its (correct) "ResizeObserver unavailable" warning on every screen
// mount. Tests that exercise the observer path override this with a capturing
// fake and restore it afterward.
if (!HTMLElement.prototype.scrollIntoView) {
	Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
		configurable: true,
		value: vi.fn(),
	});
}

if (!(globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver) {
	class NoopResizeObserver {
		observe(): void {}
		unobserve(): void {}
		disconnect(): void {}
	}
	(globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver =
		NoopResizeObserver as unknown as typeof ResizeObserver;
}

beforeEach(() => {
	// Always install a Map-backed localStorage shim. jsdom's own localStorage can
	// be present-but-broken in some environments (e.g. when node is launched with
	// a bad `--localstorage-file`, its methods aren't functions), so a plain
	// `if (window.localStorage) return;` guard would leave those broken methods in
	// place. Redefining unconditionally (the property is configurable) is
	// deterministic and functionally identical where jsdom's storage works.
	const values = new Map<string, string>();
	Object.defineProperty(window, "localStorage", {
		configurable: true,
		value: {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => values.set(key, String(value)),
			removeItem: (key: string) => values.delete(key),
			clear: () => values.clear(),
			key: (index: number) => [...values.keys()][index] ?? null,
			get length() {
				return values.size;
			},
		},
	});
	reloadFleetSortPreference();
});

afterEach(() => {
	vi.useRealTimers();
	for (const dispose of disposers.splice(0)) dispose();
	document.body.innerHTML = "";
	window.location.hash = "#/";
	setExpandThinking(false);
	setImageDisplayMode("previews");
	setSessionSidebarCollapsed(false);
	setFleetSort(DEFAULT_FLEET_SORT);
	window.localStorage.clear();
	vi.mocked(connectEvents).mockImplementation(() => () => {});
	vi.mocked(api.auth).mockResolvedValue({ mode: "local", needsPairing: false });
	vi.mocked(api.fleet).mockResolvedValue({ runtimes: [], diskSessions: [] });
	vi.mocked(api.sessions).mockResolvedValue({ sessions: [] });
	vi.mocked(api.hydrate).mockImplementation(async (key: string) => ({
		key,
		state: {
			sessionId: key,
			tasks: [],
			thinkingLevel: "off",
			isStreaming: false,
			isCompacting: false,
			steeringMode: "all",
			followUpMode: "all",
			autoCompactionEnabled: true,
			messageCount: 0,
			pendingMessageCount: 0,
		},
		messages: [],
		backgroundAgents: [],
		barrierSeq: 0,
	}));
	vi.mocked(api.messages).mockResolvedValue({ messages: [] });
	vi.mocked(api.backgroundAgents).mockResolvedValue({ agents: [] });
	vi.mocked(api.runtime).mockImplementation(async (key: string) => ({
		key,
		cwd: "/home/test/project",
		state: {
			sessionId: key,
			thinkingLevel: "off",
			isStreaming: false,
			isCompacting: false,
			steeringMode: "all",
			followUpMode: "all",
			autoCompactionEnabled: true,
			messageCount: 0,
			pendingMessageCount: 0,
		},
		backgroundAgents: [],
		needsAttention: false,
		createdAt: new Date().toISOString(),
		lastActivity: new Date().toISOString(),
	}));
	vi.mocked(api.subagentMessages).mockResolvedValue({
		agent: {
			agentId: "bg1",
			agentType: "Explore",
			taskSummary: "scan things",
			startedAt: new Date().toISOString(),
			status: "completed",
		},
		messages: [],
	});
	vi.mocked(api.models).mockResolvedValue({ models: [] });
	vi.mocked(api.settingsModels).mockResolvedValue({ models: [] });
	vi.mocked(api.agentTypes).mockResolvedValue({ agentTypes: [] });
	vi.mocked(api.settings).mockResolvedValue({ defaultProvider: "anthropic", defaultModel: "m1" });
	vi.mocked(api.saveSettings).mockImplementation(async (settings) => settings);
	vi.mocked(api.deleteSession).mockReset().mockResolvedValue({ ok: true });
	vi.mocked(api.renameDiskSession)
		.mockReset()
		.mockImplementation(async (_path: string, name: string) => ({ name }));
	vi.mocked(api.generateSessionTitle).mockReset().mockResolvedValue({ title: "Generated title" });
	vi.mocked(api.stopRuntime).mockResolvedValue({ ok: true });
	vi.mocked(api.createRuntime).mockImplementation(async (cwd: string) => ({
		key: "new-key",
		cwd,
		state: {
			sessionId: "new",
			thinkingLevel: "off",
			isStreaming: false,
			isCompacting: false,
			steeringMode: "all",
			followUpMode: "all",
			autoCompactionEnabled: true,
			messageCount: 0,
			pendingMessageCount: 0,
		},
		backgroundAgents: [],
		needsAttention: false,
		createdAt: new Date().toISOString(),
		lastActivity: new Date().toISOString(),
	}));
	vi.mocked(api.devices).mockResolvedValue({ devices: [] });
	vi.mocked(api.unpair).mockResolvedValue({ ok: true });
	vi.mocked(api.version).mockResolvedValue({ version: "0.0.0-test" });
	vi.mocked(api.stats).mockResolvedValue({
		sessionId: "s1",
		userMessages: 1,
		assistantMessages: 1,
		toolCalls: 0,
		toolResults: 0,
		totalMessages: 2,
		tokens: { input: 1200, output: 45000, cacheRead: 0, cacheWrite: 12, total: 46212 },
		cost: 0.42,
	});
	vi.mocked(api.performance).mockResolvedValue({ models: [] });
	vi.mocked(api.resources).mockResolvedValue({
		contextFiles: [],
		skills: [],
		extensions: [],
		promptTemplates: [],
		systemPromptPresent: false,
	});
	vi.mocked(api.commands).mockResolvedValue({ commands: [] });
	vi.mocked(api.branch).mockResolvedValue({ branch: null });
	vi.mocked(api.pair).mockResolvedValue({
		device: {
			id: "d1",
			identity: "alice@example.com",
			createdAt: new Date().toISOString(),
			expiresAt: new Date().toISOString(),
		},
	});
	vi.mocked(api.pending).mockResolvedValue({ steering: [], followUp: [] });
	vi.mocked(api.dequeue).mockResolvedValue({ steering: [], followUp: [] });
	vi.mocked(api.forkMessages).mockResolvedValue({ messages: [] });
	vi.mocked(api.fork).mockResolvedValue({ text: "", cancelled: false });
	vi.mocked(api.dailyCost).mockResolvedValue({ cost: 0.42, main: 0.42, subagent: 0 });
	vi.unstubAllGlobals();
	Reflect.deleteProperty(window, "matchMedia");
	vi.mocked(api.places).mockResolvedValue({ places: [{ label: "home", path: "/home/test" }] });
	vi.mocked(api.upload).mockImplementation(async (_dir: string, file: File) => ({
		path: `/home/test/project/.dreb-dashboard-uploads/${file.name}`,
	}));
	vi.mocked(api.mkdir).mockImplementation(async (dir: string, name: string) => ({ path: `${dir}/${name}` }));
	vi.mocked(api.trustContextFolder).mockImplementation(async (path: string) => ({
		evaluation: { canonicalTarget: path, state: "trusted-root", grantingRoot: path },
		settings: {},
		addedRoot: path,
	}));
	vi.mocked(api.untrustContextFolder).mockImplementation(async (path: string) => ({
		evaluation: { canonicalTarget: path, state: "untrusted" },
		settings: {},
		removedRoot: path,
	}));
	vi.mocked(api.removeTrustedContextFolder).mockImplementation(async (path: string) => ({
		settings: {},
		removedFolder: path,
	}));
	vi.mocked(api.listFiles).mockResolvedValue({
		path: "/home/test",
		contextTrust: { canonicalTarget: "/home/test", state: "untrusted" },
		entries: [
			{ name: "src", type: "dir", size: 0, modified: new Date().toISOString() },
			{ name: "readme.md", type: "file", size: 1200, modified: new Date().toISOString() },
		],
	});
});

function mount(element: () => any): HTMLElement {
	const { container, dispose } = mountDisposable(element);
	disposers.push(dispose);
	return container;
}

function mountDisposable(element: () => any): { container: HTMLElement; dispose: () => void } {
	const container = document.createElement("div");
	document.body.appendChild(container);
	return { container, dispose: render(element, container) };
}

function makeStore() {
	// createAppStore touches window.location.hash — jsdom provides it.
	return createAppStore();
}

async function mountCommandComposer(commands: CommandDto[]) {
	vi.mocked(api.commands).mockResolvedValueOnce({ commands });
	const baseStore = makeStore() as any;
	const store = {
		...baseStore,
		sessions: { k1: createSessionViewState("k1") },
		fleet: () => ({
			runtimes: commands.some((command) => command.name === "scoped-models") ? [runtimeInfo("k1")] : [],
			diskSessions: [],
		}),
		hydrateSession: vi.fn(async () => {}),
		refreshDiskSessions: vi.fn(async () => {}),
		removeRuntime: vi.fn(async () => {}),
		stopRuntime: vi.fn(async () => {}),
		navigate: vi.fn(),
	};
	const element = mount(() => <SessionScreen store={store} sessionKey="k1" />);
	await new Promise((resolve) => setTimeout(resolve, 10));
	return { element, store, textarea: element.querySelector("textarea") as HTMLTextAreaElement };
}

async function submitComposer(textarea: HTMLTextAreaElement, text: string): Promise<void> {
	textarea.value = text;
	textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
	textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
	await new Promise((resolve) => setTimeout(resolve, 10));
}

function runtimeInfo(key: string, cwd = "/home/test/project"): RuntimeInfoDto {
	return {
		key,
		cwd,
		state: {
			sessionId: key,
			tasks: [],
			thinkingLevel: "off",
			isStreaming: false,
			isCompacting: false,
			steeringMode: "all",
			followUpMode: "all",
			autoCompactionEnabled: true,
			messageCount: 0,
			pendingMessageCount: 0,
		},
		backgroundAgents: [],
		needsAttention: false,
		createdAt: new Date(0).toISOString(),
		lastActivity: new Date(0).toISOString(),
	};
}

function stubMobile(matches = true) {
	const events = new EventTarget();
	const addEventListener = vi.fn(events.addEventListener.bind(events));
	const removeEventListener = vi.fn(events.removeEventListener.bind(events));
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		value: vi.fn((query: string) => ({
			get matches() {
				return matches;
			},
			media: query,
			onchange: null,
			addListener: vi.fn(),
			removeListener: vi.fn(),
			addEventListener,
			removeEventListener,
			dispatchEvent: events.dispatchEvent.bind(events),
		})),
	});
	return {
		addEventListener,
		removeEventListener,
		resize(next: boolean) {
			matches = next;
			events.dispatchEvent(Object.assign(new Event("change"), { matches }));
		},
	};
}

function stubObjectUrls() {
	let nextUrl = 0;
	const createObjectURL = vi.fn(() => `blob:mock-${++nextUrl}`);
	const revokeObjectURL = vi.fn();
	Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectURL });
	Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectURL });
	return { createObjectURL, revokeObjectURL };
}

function sizedImage(name: string, size: number): File {
	const file = new File(["x"], name, { type: "image/png" });
	Object.defineProperty(file, "size", { configurable: true, value: size });
	return file;
}

function maxTotalImageBytesLabel(): string {
	return `${(MAX_TOTAL_IMAGE_BYTES / (1024 * 1024)).toFixed(1)} MB`;
}

function rejectOnAbort<T>(signal: AbortSignal | undefined): Promise<T> {
	return new Promise<T>((_, reject) => {
		if (!signal) throw new Error("expected AbortSignal");
		signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
	});
}

/** Build a populated session state to exercise entry rendering. */
function populatedSession(key: string): SessionViewState {
	const state = createSessionViewState(key);
	applySessionEvent(state, { type: "agent_start" });
	applySessionEvent(state, {
		type: "message_end",
		message: {
			role: "assistant",
			model: "test-model",
			content: [
				{ type: "thinking", thinking: "pondering" },
				{ type: "text", text: "hello world" },
			],
		},
	});
	applySessionEvent(state, {
		type: "tool_execution_start",
		toolCallId: "t1",
		toolName: "edit",
		args: { path: "/x.ts" },
	});
	applySessionEvent(state, {
		type: "tool_execution_end",
		toolCallId: "t1",
		toolName: "edit",
		result: { content: [{ type: "text", text: "- old\n+ new" }] },
		isError: false,
	});
	applySessionEvent(state, { type: "tasks_update", tasks: [{ title: "task one", status: "in_progress" }] });
	applySessionEvent(state, { type: "suggest_next", command: "/skill:test" });
	applySessionEvent(state, {
		type: "background_agent_start",
		agentId: "bg1",
		agentType: "Explore",
		taskSummary: "scan things",
		sessionDir: "/dir",
	});
	return state;
}

function setDetailsOpen(details: HTMLDetailsElement, open: boolean): void {
	details.open = open;
	details.dispatchEvent(new Event("toggle"));
}

function toolEntryFromEvents(params: {
	toolName: string;
	args?: Record<string, unknown>;
	resultText?: string;
	details?: unknown;
	isError?: boolean;
}): ToolEntry {
	const state = createSessionViewState(`tool-${params.toolName}`);
	const toolCallId = `t-${params.toolName}-${state.entries.length}`;
	applySessionEvent(state, {
		type: "tool_execution_start",
		toolCallId,
		toolName: params.toolName,
		args: params.args ?? {},
	});
	applySessionEvent(state, {
		type: "tool_execution_end",
		toolCallId,
		toolName: params.toolName,
		result: {
			content: [{ type: "text", text: params.resultText ?? "" }],
			details: params.details,
		},
		isError: params.isError ?? false,
	});
	const entry = state.entries.find(
		(item): item is ToolEntry => item.kind === "tool" && item.toolCallId === toolCallId,
	);
	if (!entry) throw new Error(`missing tool entry for ${params.toolName}`);
	return entry;
}

describe("automation inventory and saved records", () => {
	afterEach(() => {
		vi.mocked(api.automations).mockReset().mockResolvedValue({ runs: [] });
		vi.mocked(api.automationTranscript).mockReset();
	});

	function run(id: string, cwd: string, startedAt: number, status: AutomationRun["status"]): AutomationRun {
		const model = { provider: "test", model: "offline", tools: [] };
		return {
			id,
			draft: { name: id, cwd, instructions: id, orchestrator: model, guard: model },
			status,
			startedAt,
			compactions: 2,
			decisions: [{ action: "continue", report: "more evidence needed", at: startedAt }],
			setupFile: `${cwd}/${id}-setup.jsonl`,
			workFile: `${cwd}/${id}-work.jsonl`,
			guardFiles: [`${cwd}/${id}-guard-a.jsonl`, `${cwd}/${id}-guard-b.jsonl`],
		};
	}

	function automationInventory(runs: AutomationRun[]): Awaited<ReturnType<typeof api.automations>> {
		return {
			runs,
			diskSetups: runs.map((r) => ({
				id: `setup-${r.id}`,
				path: r.setupFile,
				cwd: r.draft.cwd,
				name: r.draft.name,
				messageCount: 2,
				firstMessage: "Original setup message",
				created: new Date(r.startedAt).toISOString(),
				modified: new Date(r.endedAt ?? r.startedAt).toISOString(),
			})),
			runSessions: Object.fromEntries(
				runs
					.filter((r) => !r.endedAt)
					.map((r) => {
						const runtime = runtimeInfo(r.id, r.draft.cwd);
						runtime.createdAt = new Date(r.startedAt).toISOString();
						runtime.state.sessionFile = r.status === "reviewing" ? r.guardFiles.at(-1) : r.workFile;
						return [r.id, runtime];
					}),
			),
		};
	}

	it("serializes inventory polls and keeps the shared Fleet default order", async () => {
		vi.useFakeTimers();
		const live = [
			run("z", "/z", 0, "working"),
			run("c", "/a", 2, "reviewing"),
			run("b", "/a", 1, "working"),
			run("a", "/a", 1, "working"),
		];
		const past = [
			{ ...run("old-z", "/z", 0, "failed"), endedAt: 4 },
			{ ...run("old-a", "/a", 1, "interrupted"), endedAt: 2 },
			{ ...run("old-b", "/a", 0, "stopped"), endedAt: 3 },
		];
		const first = Promise.withResolvers<Awaited<ReturnType<typeof api.automations>>>();
		const inventory = vi.mocked(api.automations).mockClear();
		inventory
			.mockReturnValueOnce(first.promise)
			.mockResolvedValue(automationInventory([...past, ...live].reverse().map((r) => ({ ...r, compactions: 4 }))));
		const stop = vi.mocked(api.stopAutomation).mockClear().mockResolvedValueOnce({ ok: true });
		const store = makeStore();
		const { container: el, dispose } = mountDisposable(() => <AutomateScreen store={store} />);
		try {
			await vi.advanceTimersByTimeAsync(30_000);
			expect(inventory).toHaveBeenCalledTimes(1);
			first.resolve(automationInventory([...live, ...past]));
			await vi.advanceTimersByTimeAsync(0);
			const names = (parent: ParentNode) =>
				Array.from(parent.querySelectorAll(".session-title .name"), (e) => e.textContent);
			const history = () =>
				Array.from(el.querySelectorAll(".past-sessions tbody"), (group) => [
					group.querySelector("h3")?.textContent,
					Array.from(group.querySelectorAll(".disk-row .name"), (name) => name.textContent),
				]);
			const active = el.querySelector(".live-sessions")!;
			const liveOrder = ["a", "b", "c", "z"];
			// Live cards stay in cwd/start/id order; history rows and groups are newest activity first.
			const pastOrder = [
				["/z", ["old-z"]],
				["/a", ["old-b", "old-a"]],
			];
			expect(names(active)).toEqual(liveOrder);
			expect(el.querySelector(".past-sessions article")).toBeNull();
			expect(history()).toEqual(pastOrder);
			const card = active.querySelector("article")!;
			expect(card.textContent).toContain("Compactions: 2 · Guard decisions: 1");
			expect(card.textContent).toContain("Latest: continue — more evidence needed");
			const liveDetails = card.querySelector<HTMLDetailsElement>("details")!;
			const savedDetails = el.querySelector<HTMLDetailsElement>(".past-sessions .disk-row details")!;
			expect(liveDetails.open).toBe(true);
			expect(savedDetails.open).toBe(false);
			liveDetails.querySelector("summary")!.click();
			savedDetails.querySelector("summary")!.click();
			expect(liveDetails.open).toBe(false);
			expect(savedDetails.open).toBe(true);
			await vi.advanceTimersByTimeAsync(3_000);
			expect(inventory).toHaveBeenCalledTimes(2);
			expect(active.querySelector("article")).toBe(card);
			expect(liveDetails.open).toBe(false);
			expect(savedDetails.open).toBe(true);
			expect(card.textContent).toContain("Compactions: 4");
			expect(names(active)).toEqual(liveOrder);
			expect(history()).toEqual(pastOrder);
			Array.from(card.querySelectorAll("button"))
				.find((button) => button.textContent === "stop runtime")!
				.click();
			expect(stop).toHaveBeenCalledExactlyOnceWith("a");
			await vi.advanceTimersByTimeAsync(0);
			expect(inventory).toHaveBeenCalledTimes(3);
		} finally {
			dispose();
			store.stop();
		}
		await vi.advanceTimersByTimeAsync(30_000);
		expect(inventory).toHaveBeenCalledTimes(3);
		expect(inventory.mock.lastCall?.[0]?.aborted).toBe(true);
	});

	it("warns when automation history could not be saved and stays dismissed while unchanged", async () => {
		vi.useFakeTimers();
		const stale =
			"Dashboard could not save automation history. Run records and final reports may be out of date after a restart.";
		const recovered = "Automation history is behind again after the store failed a second time.";
		const inventory = vi.mocked(api.automations).mockClear().mockResolvedValue({ runs: [], saveIssue: stale });
		const store = makeStore();
		const { container: el, dispose } = mountDisposable(() => <AutomateScreen store={store} />);
		try {
			const banners = () => Array.from(el.querySelectorAll(".banner.warning"));
			await vi.waitFor(() => expect(banners()).toHaveLength(1));
			expect(banners()[0].textContent).toContain("out of date after a restart");
			banners()[0].querySelector<HTMLElement>(".banner-dismiss")!.click();
			// Polling keeps reporting the same fault; it does not reopen a dismissed warning.
			await vi.advanceTimersByTimeAsync(9_000);
			expect(banners()).toHaveLength(0);
			inventory.mockResolvedValue({ runs: [], saveIssue: recovered });
			await vi.advanceTimersByTimeAsync(3_000);
			expect(banners().map((banner) => banner.textContent)).toEqual([expect.stringContaining("second time")]);
		} finally {
			dispose();
			store.stop();
		}
	});

	it("tells the owner that deleting a setup row also deletes its runs, then deletes it through Fleet", async () => {
		const finished = { ...run("run-a", "/project", 0, "stopped"), endedAt: 1_000 };
		const again = { ...run("run-b", "/project", 2_000, "failed"), endedAt: 3_000, setupFile: finished.setupFile };
		const unlaunched = { ...run("bare", "/project", 4_000, "stopped"), endedAt: 5_000 };
		const inventory = automationInventory([finished, again, unlaunched]);
		vi.mocked(api.automations).mockResolvedValue({
			...inventory,
			// One setup launched two runs; the other setup never launched one.
			runs: [finished, again],
			diskSetups: [inventory.diskSetups![0], inventory.diskSetups![2]],
		});
		vi.mocked(api.deleteSession).mockClear();
		const store = makeStore();
		const { container: el, dispose } = mountDisposable(() => <AutomateScreen store={store} />);
		try {
			const rows = () => [...el.querySelectorAll<HTMLElement>(".past-sessions .disk-row")];
			await vi.waitFor(() => expect(rows()).toHaveLength(2));
			const deleteRow = async (name: string) => {
				const row = rows().find((candidate) => candidate.textContent?.includes(name))!;
				[...row.querySelectorAll<HTMLButtonElement>(".actions .btn")]
					.find((b) => b.textContent === "delete")!
					.click();
				return vi.waitFor(() => {
					const modal = el.querySelector<HTMLElement>(".modal");
					expect(modal).not.toBeNull();
					return modal!;
				});
			};
			const bare = await deleteRow("bare");
			expect(bare.textContent).not.toContain("automation run");
			[...bare.querySelectorAll<HTMLButtonElement>(".btn")].find((b) => b.textContent === "cancel")!.click();
			await vi.waitFor(() => expect(el.querySelector(".modal")).toBeNull());

			const launched = await deleteRow("run-a");
			expect(launched.textContent).toContain(
				"This also deletes its 2 automation runs: the decision history, the final report, and the Orchestrator and Guard transcripts.",
			);
			launched.querySelector<HTMLButtonElement>(".btn-danger")!.click();
			await vi.waitFor(() => expect(api.deleteSession).toHaveBeenCalledExactlyOnceWith(finished.setupFile));
		} finally {
			dispose();
			store.stop();
		}
	});

	it("gives Automate Fleet's narrow-screen toggles with run details and every saved-setup action", async () => {
		stubMobile(true);
		const live = run("live-run", "/project", 2, "working");
		const finished = { ...run("done-run", "/project", 1, "stopped"), endedAt: 3 };
		vi.mocked(api.automations).mockResolvedValue(automationInventory([live, finished]));
		const store = makeStore();
		const { container: el, dispose } = mountDisposable(() => <AutomateScreen store={store} />);
		try {
			await vi.waitFor(() => expect(el.querySelector(".past-sessions .disk-row")).not.toBeNull());
			expect(el.querySelector("h1")?.textContent).toBe("automate");
			expect(el.querySelector(".fleet-filters")).toBeNull();
			const search = el.querySelector(".live-sessions .fleet-panel-toggle:not(.fleet-sort-toggle)");
			expect(search?.getAttribute("aria-controls")).toBe("fleet-search-panel");
			expect(el.querySelector(".live-sessions .fleet-sort-toggle")?.getAttribute("aria-expanded")).toBe("false");
			expect(el.querySelector(".past-sessions .fleet-sort-toggle")?.getAttribute("aria-expanded")).toBe("false");
			expect(el.querySelector(".live-sessions article details")).not.toBeNull();
			const row = el.querySelector(".past-sessions .disk-row")!;
			expect(row.querySelector(".fleet-name-cell > details summary")?.textContent).toContain("Run details");
			expect([...row.querySelectorAll(".actions .btn")].map((button) => button.textContent)).toEqual([
				"open",
				"resume",
				"rename",
				"delete",
			]);
		} finally {
			dispose();
			store.stop();
		}
	});

	it("opens each saved transcript, the run report, and its decision history without starting a runtime", async () => {
		const base = run("run/one", "/project", 0, "stopped");
		const saved: AutomationRun = {
			...base,
			endedAt: 62_000,
			report: "Saved final report body",
			decisions: [
				{
					...base.decisions[0],
					work: {
						text: "Orchestrator final words",
						inputRequests: [
							{ method: "ask", questions: [{ question: "Keep the cache?", options: ["Yes", "No"] }] },
						],
					},
				},
			],
			underReview: { error: "Model failed" },
		};
		const expected: Record<string, string[]> = {
			report: [saved.report!],
			decisions: [
				"Review 1",
				"Orchestrator final words",
				"Keep the cache?",
				"Guard: Continue",
				"more evidence needed",
				"Review 2",
				"Error: Model failed",
				"The run ended before the Guard decided.",
			],
		};
		vi.mocked(api.automations).mockResolvedValue(automationInventory([saved]));
		vi.mocked(api.automationTranscript)
			.mockClear()
			.mockImplementation(async (_, ref) => ({
				messages: [{ role: "user", content: `Saved ${ref} body` }],
				running: false,
			}));
		vi.mocked(api.createRuntime).mockClear();
		vi.mocked(api.hydrate).mockClear();
		window.location.hash = "#automate";
		const el = mount(() => <App />);
		for (const ref of ["setup", "work", "guard-0", "guard-1", "report", "decisions"]) {
			const details = await vi.waitFor(() => {
				const details = el.querySelector<HTMLDetailsElement>(".past-sessions .disk-row .fleet-name-cell > details");
				expect(details).not.toBeNull();
				return details!;
			});
			details.querySelector("summary")!.click();
			expect(details.open).toBe(true);
			expect(details.textContent).toContain("Elapsed: 1m 2s");
			details.querySelector<HTMLAnchorElement>(`a[href="#/automation/run%2Fone/${ref}"]`)!.click();
			for (const text of expected[ref] ?? [`Saved ${ref} body`])
				await vi.waitFor(() => expect(el.querySelector("main")?.textContent).toContain(text));
			expect(el.querySelector("textarea")).toBeNull();
			el.querySelector<HTMLAnchorElement>('a.back[href="#/automate"], main a[href="#/automate"]')!.click();
		}
		expect(vi.mocked(api.automationTranscript).mock.calls.map(([id, ref]) => [id, ref])).toEqual(
			["setup", "work", "guard-0", "guard-1"].map((ref) => [saved.id, ref]),
		);
		expect(api.createRuntime).not.toHaveBeenCalled();
		expect(api.hydrate).not.toHaveBeenCalled();
	});

	it("follows a live role into the read-only Session view, with its tasks and subagent feeds", async () => {
		const live = run("live-run", "/p", 0, "working");
		vi.mocked(api.automations).mockResolvedValue(automationInventory([live]));
		const role = { ...runtimeInfo("orch-key", "/p"), automationRole: "orchestrator" as const };
		const transcript = vi
			.mocked(api.automationTranscript)
			.mockClear()
			.mockResolvedValue({ running: true, runtime: role });
		const agent = {
			agentId: "bg-1",
			agentType: "Explore",
			taskSummary: "scan the cache",
			startedAt: new Date().toISOString(),
			status: "running" as const,
		};
		vi.mocked(api.hydrate).mockImplementation(async (key: string) => ({
			key,
			automationRuntime: { cwd: "/p", settingsRevision: 0, automationRole: "orchestrator" },
			state: {
				...role.state,
				isStreaming: true,
				tasks: [{ id: "t1", title: "Index the cache", status: "in_progress" }],
			},
			messages: [{ role: "user", content: "Do the approved work" }],
			backgroundAgents: [agent],
			barrierSeq: 0,
		}));
		vi.mocked(api.subagentMessages).mockResolvedValue({
			agent,
			messages: [{ role: "assistant", content: [{ type: "text", text: "child feed text" }] }],
		});
		vi.mocked(api.subagentPending).mockClear();
		// Let any navigation queued by an earlier test land before this one sets the route.
		await new Promise((resolve) => setTimeout(resolve, 0));
		window.location.hash = "#/automation/live-run/work";
		const el = mount(() => <App />);
		try {
			await vi.waitFor(() => expect(window.location.hash).toBe("#/session/orch-key"));
			expect(transcript).toHaveBeenCalledWith("live-run", "work", expect.anything());
			await vi.waitFor(() => expect(el.textContent).toContain("tasks — 0 of 1 done"));
			expect(el.querySelector(".session-bar .title")?.textContent).toMatch(/^Orchestrator/);
			expect(el.textContent).toContain("subagents — 1 running · 0 done");
			expect(el.textContent).toContain("● working");
			expect(el.querySelector(".readonly-note")?.textContent).toContain("The automation runs this session");
			expect(el.querySelector("textarea")).toBeNull();
			expect(Array.from(el.querySelectorAll(".dock button")).some((button) => button.textContent === "■ stop")).toBe(
				false,
			);
			expect(el.querySelector<HTMLButtonElement>(".model-switcher")?.disabled).toBe(true);
			expect(el.querySelector<HTMLAnchorElement>("a.back")?.getAttribute("href")).toBe("#/automate");
			el.querySelector<HTMLButtonElement>(".subagent-list .agent-chip")!.click();
			await vi.waitFor(() => expect(window.location.hash).toBe("#/session/orch-key/subagent/bg-1"));
			await vi.waitFor(() => expect(el.textContent).toContain("child feed text"));
			expect(el.querySelector(".readonly-note")?.textContent).toContain("belongs to an automation run");
			expect(el.querySelector("textarea")).toBeNull();
			expect(Array.from(el.querySelectorAll(".dock button")).some((b) => /■ stop/.test(b.textContent ?? ""))).toBe(
				false,
			);
			expect(api.subagentPending).not.toHaveBeenCalled();
			expect(el.querySelector<HTMLAnchorElement>("a.back")?.textContent).toBe("← Orchestrator");
		} finally {
			vi.mocked(api.hydrate).mockReset();
			vi.mocked(api.subagentMessages).mockReset();
		}
	});

	it("keeps the read window across live refreshes and stops polling once the run is finished", async () => {
		vi.useFakeTimers();
		const live = run("live-run", "/p", 0, "working");
		vi.mocked(api.automations).mockResolvedValue(automationInventory([live]));
		const oldest = "oldest message in the record";
		let payload: unknown[] = [
			{ role: "user", content: oldest },
			...Array.from({ length: 159 }, (_, i) => ({ role: "user", content: `message ${i}` })),
		];
		const transcript = vi
			.mocked(api.automationTranscript)
			.mockClear()
			.mockImplementation(async () => ({ messages: payload, running: true }));
		// Arrive the way a user does: the Automate card links to each saved record.
		window.location.hash = "#/automate";
		const el = mount(() => <App />);
		try {
			await vi.advanceTimersByTimeAsync(0);
			el.querySelector<HTMLAnchorElement>('article a[href="#/automation/live-run/work"]')!.click();
			await vi.waitFor(() => expect(transcript).toHaveBeenCalledTimes(1));
			const showEarlier = () =>
				Array.from(el.querySelectorAll("button")).find((b) => b.textContent?.startsWith("show earlier"));
			// The window shows the newest 150; the oldest record is behind the fold.
			expect(showEarlier()?.textContent).toMatch(/10 hidden/);
			expect(el.textContent).not.toContain(oldest);
			showEarlier()!.click();
			expect(el.textContent).toContain(oldest);
			// Twenty new messages arrive while reading. The refresh must keep the widened window:
			// a reset to the newest 150 would hide 160 - 150 + 20 = 30 records again.
			payload = [...payload, ...Array.from({ length: 20 }, (_, i) => ({ role: "user", content: `newest ${i}` }))];
			await vi.advanceTimersByTimeAsync(1_500);
			await vi.waitFor(() => expect(transcript).toHaveBeenCalledTimes(2));
			expect(el.textContent).toContain("newest 19");
			expect(showEarlier()?.textContent).toMatch(/^show earlier 20 \(20 hidden\)$/);
			// When the run finishes, the transcript cannot grow: the last poll reports it and the
			// timer is not rescheduled (no repeated full-file reads for a finished run).
			vi.mocked(api.automationTranscript).mockImplementation(async () => ({ messages: payload, running: false }));
			await vi.advanceTimersByTimeAsync(1_500);
			await vi.waitFor(() => expect(transcript).toHaveBeenCalledTimes(3));
			await vi.advanceTimersByTimeAsync(120_000);
			expect(transcript).toHaveBeenCalledTimes(3);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("app store integration", () => {
	it("topbar announces retrying live state with text, not color alone", async () => {
		let captured: EventStreamHandlers | undefined;
		vi.mocked(connectEvents).mockImplementation((handlers) => {
			captured = handlers;
			return () => {};
		});
		const store = makeStore();
		await store.start();
		if (!captured?.onStatusChange) throw new Error("connection status handler missing");
		captured.onStatusChange({ state: "retrying", attempt: 2, retryDelayMs: 1500, retryAt: Date.now() + 1500 });
		const el = mount(() => <Topbar store={store} active="fleet" />);
		expect(el.textContent).toContain("retrying in 2s");
		expect(el.querySelector("output")).not.toBeNull();
	});

	it("constrains a long remote device label while preserving its full text", async () => {
		const device = "phone.a-very-long-tailnet-name.ts.net";
		vi.mocked(api.auth).mockResolvedValueOnce({
			mode: "remote",
			needsPairing: false,
			identity: "alice@example.com",
			device,
		});
		const store = makeStore();
		await store.start();
		const el = mount(() => <Topbar store={store} active="fleet" />);
		const badge = el.querySelector(".mode-badge");
		const label = `remote · ${device} via tailscale`;
		expect(badge?.getAttribute("title")).toBe(label);
		expect(badge?.querySelector(".mode-badge-text")?.textContent).toBe(label);
		store.stop();
	});

	it("session view anchors live connection status in the persistent session header", async () => {
		stubMobile(true);
		let captured: EventStreamHandlers | undefined;
		vi.mocked(connectEvents).mockImplementation((handlers) => {
			captured = handlers;
			return () => {};
		});
		const store = makeStore();
		await store.start();
		const el = mount(() => <SessionScreen store={store} sessionKey="k-live-status" />);
		const headerStatus = () =>
			el.querySelector("header.session-bar .session-bar-main .session-connection-indicator") as HTMLElement | null;
		const footerStatus = () => el.querySelector("footer.dock .connection-indicator") as HTMLElement | null;
		expect(headerStatus()?.querySelector("output")).not.toBeNull();
		expect(footerStatus()).toBeNull();
		if (!captured?.onStatusChange) throw new Error("connection status handler missing");

		captured.onStatusChange({ state: "retrying", attempt: 2, retryDelayMs: 1500, retryAt: Date.now() + 1500 });
		expect(headerStatus()?.textContent).toContain("retrying in 2s");
		expect(footerStatus()).toBeNull();

		captured.onStatusChange({ state: "resyncing", attempt: 2 });
		expect(headerStatus()?.textContent).toContain("recovering live state");

		captured.onStatusChange({ state: "auth_failed", attempt: 2 });
		expect(headerStatus()?.textContent).toContain("live connection unauthorized");

		const collapseTopChrome = [...el.querySelectorAll("button")].find((button) =>
			button.textContent?.includes("details ▴"),
		);
		if (!collapseTopChrome) throw new Error("top chrome collapse control missing");
		collapseTopChrome.click();
		expect(el.querySelector("header.session-bar.collapsed .session-connection-indicator")?.textContent).toContain(
			"live connection unauthorized",
		);

		const collapseComposer = [...el.querySelectorAll("button")].find((button) =>
			button.textContent?.includes("compose ▾"),
		);
		if (!collapseComposer) throw new Error("composer collapse control missing");
		collapseComposer.click();
		expect(el.textContent).toContain("composer hidden for transcript reading");
		expect(headerStatus()?.textContent).toContain("live connection unauthorized");
		expect(footerStatus()).toBeNull();
	});

	it("dismissToast removes reducer toast and does not resurrect after later sync", async () => {
		let captured: EventStreamHandlers | undefined;
		vi.mocked(connectEvents).mockImplementation((handlers) => {
			captured = handlers;
			return () => {};
		});
		const store = makeStore();

		await store.start();
		if (!captured) throw new Error("connectEvents was not called");

		captured.onEnvelope({ seq: 1, key: "k1", event: { type: "extension_error", error: "boom" } });
		expect(store.sessions.k1?.toasts).toHaveLength(1);
		const toast = store.sessions.k1?.toasts[0];
		expect(toast).toMatchObject({ text: "extension error: boom", tone: "error" });
		if (!toast) throw new Error("toast was not created");

		store.dismissToast(toast.id);
		expect(store.sessions.k1?.toasts).toHaveLength(0);

		captured.onEnvelope({ seq: 2, key: "k1", event: { type: "agent_start" } });
		expect(store.sessions.k1?.toasts).toHaveLength(0);
		expect(store.sessions.k1?.toasts.some((item) => item.id === toast.id)).toBe(false);
	});

	it("session banners collect fallback, status, and toast sources with independent dismissal", async () => {
		const runtime = runtimeInfo("banner-sources");
		runtime.state.modelFallbackMessage = "fallback model is active";
		vi.mocked(api.fleet).mockResolvedValueOnce({ runtimes: [runtime], diskSessions: [] });
		vi.mocked(api.hydrate).mockResolvedValueOnce({
			key: runtime.key,
			state: runtime.state,
			messages: [],
			backgroundAgents: [],
			barrierSeq: 0,
		});
		let captured: EventStreamHandlers | undefined;
		vi.mocked(connectEvents).mockImplementation((handlers) => {
			captured = handlers;
			return () => {};
		});
		window.location.hash = `#/session/${runtime.key}`;
		const store = makeStore();
		await store.start();
		const el = mount(() => <SessionScreen store={store} sessionKey={runtime.key} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		if (!captured) throw new Error("connectEvents was not called");

		captured.onEnvelope({
			seq: 1,
			key: runtime.key,
			event: {
				type: "message_end",
				message: {
					role: "assistant",
					stopReason: "error",
					errorMessage: "provider failed terminally",
					content: [],
				},
			},
		});
		captured.onEnvelope({ seq: 2, key: runtime.key, event: { type: "extension_error", error: "plugin exploded" } });

		const banner = (key: string) => el.querySelector<HTMLElement>(`[data-banner-key="${key}"]`);
		const status = store.sessions[runtime.key]?.statusEntries.find(
			(entry) => entry.text === "provider failed terminally",
		);
		const toast = store.sessions[runtime.key]?.toasts.find(
			(entry) => entry.text === "extension error: plugin exploded",
		);
		if (!status || !toast) throw new Error("expected status and toast banner sources");
		expect(banner("fallback")?.textContent).toContain("fallback model is active");
		expect(banner(`status:${status.id}`)?.textContent).toContain("provider failed terminally");
		expect(banner(`toast:${toast.id}`)?.textContent).toContain("extension error: plugin exploded");

		banner("fallback")?.querySelector<HTMLButtonElement>(".banner-dismiss")?.click();
		expect(banner("fallback")).toBeNull();
		expect(banner(`status:${status.id}`)).not.toBeNull();
		expect(banner(`toast:${toast.id}`)).not.toBeNull();

		banner(`status:${status.id}`)?.querySelector<HTMLButtonElement>(".banner-dismiss")?.click();
		expect(store.sessions[runtime.key]?.statusEntries.find((entry) => entry.id === status.id)?.dismissed).toBe(true);
		expect(store.sessions[runtime.key]?.needsAttention).toBe(true);
		expect(banner(`status:${status.id}`)).toBeNull();
		expect(banner(`toast:${toast.id}`)).not.toBeNull();

		banner(`toast:${toast.id}`)?.querySelector<HTMLButtonElement>(".banner-dismiss")?.click();
		expect(store.sessions[runtime.key]?.toasts).toHaveLength(0);
		expect(banner(`toast:${toast.id}`)).toBeNull();
	});

	it("creates an automation on dialog submit and stays on Automate until explicitly opened", async () => {
		window.location.hash = "#/";
		const setup = runtimeInfo("setup-key", "/home/test");
		const firstPrompt = "Draft a release plan";
		const createSetup = vi.mocked(api.createRuntime).mockClear();
		createSetup.mockImplementationOnce(async () => {
			vi.mocked(api.automations).mockResolvedValueOnce({ runs: [], setups: [setup] });
			return setup;
		});
		vi.mocked(api.hydrate).mockClear();
		const el = mount(() => <App />);
		el.querySelector<HTMLAnchorElement>('nav a[href="#/automate"]')!.click();
		await vi.waitFor(() => expect(el.querySelector("h1")?.textContent).toBe("automate"));
		expect(createSetup).not.toHaveBeenCalled();
		const button = Array.from(el.querySelectorAll("button")).find((b) => b.textContent === "+ new automation")!;
		button.click();
		const dialog = el.querySelector('[role="dialog"][aria-label="new automation"]')!;
		const start = Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent === "start automation")!;
		expect(start.disabled).toBe(false);
		const cwd = dialog.querySelector<HTMLInputElement>("#new-session-cwd")!;
		cwd.value = setup.cwd;
		cwd.dispatchEvent(new InputEvent("input", { bubbles: true }));
		const prompt = dialog.querySelector<HTMLTextAreaElement>("#new-session-prompt")!;
		prompt.value = firstPrompt;
		prompt.dispatchEvent(new InputEvent("input", { bubbles: true }));
		expect(createSetup).not.toHaveBeenCalled();
		start.click();
		const open = await vi.waitFor(() => {
			expect(el.querySelector('[role="dialog"]')).toBeNull();
			const open = Array.from(el.querySelectorAll<HTMLButtonElement>(".live-sessions article button")).find(
				(b) => b.textContent === "open",
			);
			expect(open).toBeDefined();
			return open!;
		});
		expect(createSetup).toHaveBeenCalledExactlyOnceWith(setup.cwd, { firstPrompt, automationSetup: true });
		expect(window.location.hash).toBe("#/automate");
		expect(el.querySelector(".composer textarea")).toBeNull();
		expect(api.hydrate).not.toHaveBeenCalled();
		open.click();
		await vi.waitFor(() => expect(el.querySelector(".composer textarea")).not.toBeNull());
		expect(window.location.hash).toBe("#/automate/setup/setup-key");
	});

	it("viewed session toasts render as banners instead of app-global toasts", async () => {
		const runtime = runtimeInfo("app-viewed-toast");
		vi.mocked(api.fleet).mockResolvedValueOnce({ runtimes: [runtime], diskSessions: [] });
		let captured: EventStreamHandlers | undefined;
		vi.mocked(connectEvents).mockImplementation((handlers) => {
			captured = handlers;
			return () => {};
		});
		window.location.hash = `#/session/${runtime.key}`;
		const el = mount(() => <App />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		if (!captured) throw new Error("connectEvents was not called");

		captured.onEnvelope({
			seq: 1,
			key: runtime.key,
			event: { type: "extension_error", error: "visible only in transcript chrome" },
		});

		expect(el.querySelector('[data-banner-key^="toast:"]')?.textContent).toContain(
			"extension error: visible only in transcript chrome",
		);
		expect(el.querySelector(".toast-region .toast")).toBeNull();
	});

	it("dashboard_resync rehydrates the active session route", async () => {
		let captured: EventStreamHandlers | undefined;
		vi.mocked(connectEvents).mockImplementation((handlers) => {
			captured = handlers;
			return () => {};
		});
		vi.mocked(api.resync).mockResolvedValue({
			fleet: { runtimes: [], diskSessions: [] },
			active: {
				key: "k-resync",
				state: {
					sessionId: "k-resync",
					tasks: [],
					thinkingLevel: "off",
					isStreaming: false,
					isCompacting: false,
					steeringMode: "all",
					followUpMode: "all",
					autoCompactionEnabled: true,
					messageCount: 1,
					pendingMessageCount: 0,
				},
				messages: [{ role: "assistant", content: [{ type: "text", text: "fresh transcript" }] }],
				backgroundAgents: [
					{
						agentId: "resynced-route",
						agentType: "feature-dev",
						taskSummary: "resynced routing",
						startedAt: new Date().toISOString(),
						status: "completed",
						arbitrations: [
							{
								status: "success",
								proposed: { agent: "Explore", model: "provider/frontier", thinking: "high" },
								final: { agent: "feature-dev", model: "provider/cheap", thinking: "low" },
								changed: ["agent", "model", "thinking"],
							},
						],
					},
				],
				barrierSeq: 3,
			},
			barrierSeq: 3,
		});
		window.location.hash = "#/session/k-resync";
		const store = makeStore();

		await store.start();
		if (!captured) throw new Error("connectEvents was not called");
		captured.onEnvelope({ seq: 1, key: "k-resync", event: { type: "agent_start" } });
		expect(store.sessions["k-resync"]?.streaming).toBe(true);

		captured.onEnvelope({ seq: 2, key: "", event: { type: "dashboard_resync", reason: "buffer_gap" } });
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(api.resync).toHaveBeenCalledWith("k-resync", undefined, expect.any(AbortSignal));
		expect(store.sessions["k-resync"]?.entries[0]?.kind).toBe("assistant");
		expect(store.sessions["k-resync"]?.backgroundAgents["resynced-route"]).toMatchObject({
			agentType: "feature-dev",
			arbitrations: [{ final: { agent: "feature-dev", model: "provider/cheap", thinking: "low" } }],
		});
	});

	it("touch scrolling the transcript suspends stick-to-bottom while streaming", async () => {
		let captured: EventStreamHandlers | undefined;
		vi.mocked(connectEvents).mockImplementation((handlers) => {
			captured = handlers;
			return () => {};
		});
		const store = makeStore();
		await store.start();
		if (!captured) throw new Error("connectEvents was not called");
		const el = mount(() => <SessionScreen store={store} sessionKey="k-scroll" />);
		captured.onEnvelope({ seq: 1, key: "k-scroll", event: { type: "agent_start" } });
		await new Promise((resolve) => setTimeout(resolve, 0));
		const chat = el.querySelector(".chat") as HTMLElement;
		let scrollHeight = 500;
		Object.defineProperty(chat, "clientHeight", { configurable: true, value: 100 });
		Object.defineProperty(chat, "scrollHeight", { configurable: true, get: () => scrollHeight });
		chat.scrollTop = 400;
		chat.dispatchEvent(new Event("scroll", { bubbles: true }));

		const touchEvent = (type: string, clientY: number) => {
			const event = new Event(type, { bubbles: true }) as Event & { touches: Array<{ clientY: number }> };
			event.touches = [{ clientY }];
			return event;
		};
		chat.dispatchEvent(touchEvent("touchstart", 300));
		scrollHeight = 900;
		captured.onEnvelope({
			seq: 2,
			key: "k-scroll",
			event: { type: "tool_execution_start", toolCallId: "b1", toolName: "bash", args: { command: "yes" } },
		});
		await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
		expect(chat.scrollTop).toBe(400);

		// The finger drags DOWN the screen (clientY increases) — an up-scroll.
		chat.dispatchEvent(touchEvent("touchmove", 360));
		chat.scrollTop = 200;
		chat.dispatchEvent(new Event("scroll", { bubbles: true }));
		chat.dispatchEvent(new Event("touchend", { bubbles: true }));
		scrollHeight = 1200;
		captured.onEnvelope({
			seq: 3,
			key: "k-scroll",
			event: { type: "tool_execution_update", toolCallId: "b1", content: "new output" },
		});
		await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
		expect(chat.scrollTop).toBe(200);
	});

	it("keeps following when content grows without a user scroll (no silent drop-out)", async () => {
		let captured: EventStreamHandlers | undefined;
		vi.mocked(connectEvents).mockImplementation((handlers) => {
			captured = handlers;
			return () => {};
		});
		const store = makeStore();
		await store.start();
		if (!captured) throw new Error("connectEvents was not called");
		const el = mount(() => <SessionScreen store={store} sessionKey="k-grow" />);
		captured.onEnvelope({ seq: 1, key: "k-grow", event: { type: "agent_start" } });
		await new Promise((resolve) => setTimeout(resolve, 0));
		const chat = el.querySelector(".chat") as HTMLElement;
		let scrollHeight = 500;
		Object.defineProperty(chat, "clientHeight", { configurable: true, value: 100 });
		Object.defineProperty(chat, "scrollHeight", { configurable: true, get: () => scrollHeight });

		// User is parked at the bottom.
		chat.scrollTop = 400;
		chat.dispatchEvent(new Event("scroll", { bubbles: true }));

		// Content grows below (e.g. a long tool output) and a spurious scroll event
		// fires while the viewport now measures "not at bottom" — the old absolute
		// at-bottom check would latch follow off here.
		scrollHeight = 900;
		chat.dispatchEvent(new Event("scroll", { bubbles: true }));

		// A subsequent envelope must still pin to the new bottom.
		scrollHeight = 1000;
		captured.onEnvelope({
			seq: 2,
			key: "k-grow",
			event: { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "yes" } },
		});
		await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
		expect(chat.scrollTop).toBe(1000);
	});

	it("keeps following when an assistant→tool reflow lowers scrollTop with no user input", async () => {
		// The residual drop-out: at a tool boundary the transcript reflows (streamed
		// message replaced by full markdown, assistant-turn DOM recreated) and the
		// browser LOWERS scrollTop while a tool card is appended below. No wheel /
		// touch / pointer / key input precedes the resulting scroll event, so it must
		// not be misread as a user up-scroll.
		let captured: EventStreamHandlers | undefined;
		vi.mocked(connectEvents).mockImplementation((handlers) => {
			captured = handlers;
			return () => {};
		});
		const store = makeStore();
		await store.start();
		if (!captured) throw new Error("connectEvents was not called");
		const el = mount(() => <SessionScreen store={store} sessionKey="k-reflow" />);
		captured.onEnvelope({ seq: 1, key: "k-reflow", event: { type: "agent_start" } });
		await new Promise((resolve) => setTimeout(resolve, 0));
		const chat = el.querySelector(".chat") as HTMLElement;
		let scrollHeight = 900;
		Object.defineProperty(chat, "clientHeight", { configurable: true, value: 100 });
		Object.defineProperty(chat, "scrollHeight", { configurable: true, get: () => scrollHeight });

		// Parked at the resting bottom.
		chat.scrollTop = 800;
		chat.dispatchEvent(new Event("scroll", { bubbles: true }));

		// Reflow: assistant completion lowers scrollTop by 300, a tool card grows the
		// content far below, and the browser emits a scroll event — WITHOUT any input.
		scrollHeight = 1500;
		chat.scrollTop = 500;
		chat.dispatchEvent(new Event("scroll", { bubbles: true }));

		// The next envelope must still pin to the new bottom (follow survived).
		scrollHeight = 1600;
		captured.onEnvelope({
			seq: 2,
			key: "k-reflow",
			event: { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "yes" } },
		});
		await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
		expect(chat.scrollTop).toBe(1600);
	});

	it("releases follow when the user wheels up before a scroll (deliberate up-scroll)", async () => {
		let captured: EventStreamHandlers | undefined;
		vi.mocked(connectEvents).mockImplementation((handlers) => {
			captured = handlers;
			return () => {};
		});
		const store = makeStore();
		await store.start();
		if (!captured) throw new Error("connectEvents was not called");
		const el = mount(() => <SessionScreen store={store} sessionKey="k-wheelup" />);
		captured.onEnvelope({ seq: 1, key: "k-wheelup", event: { type: "agent_start" } });
		await new Promise((resolve) => setTimeout(resolve, 0));
		const chat = el.querySelector(".chat") as HTMLElement;
		let scrollHeight = 900;
		Object.defineProperty(chat, "clientHeight", { configurable: true, value: 100 });
		Object.defineProperty(chat, "scrollHeight", { configurable: true, get: () => scrollHeight });

		chat.scrollTop = 800;
		chat.dispatchEvent(new Event("scroll", { bubbles: true }));

		// A genuine wheel-up followed by the resulting decreased scrollTop releases.
		chat.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
		chat.scrollTop = 300;
		chat.dispatchEvent(new Event("scroll", { bubbles: true }));

		// Later growth must NOT yank the released view back to the bottom.
		scrollHeight = 1600;
		captured.onEnvelope({
			seq: 2,
			key: "k-wheelup",
			event: { type: "tool_execution_start", toolCallId: "t2", toolName: "bash", args: { command: "yes" } },
		});
		await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
		expect(chat.scrollTop).toBe(300);
	});

	it("re-pins the transcript when observed content or viewport changes without a new envelope", async () => {
		// Record each registration: the screen must attach two independent
		// observers, one to .chat-inner content and one to the .chat viewport.
		const observers: Array<{ callback: ResizeObserverCallback; observed?: Element }> = [];
		class FakeRO {
			private readonly registration: { callback: ResizeObserverCallback; observed?: Element };
			constructor(callback: ResizeObserverCallback) {
				this.registration = { callback };
				observers.push(this.registration);
			}
			observe(element: Element): void {
				this.registration.observed = element;
			}
			unobserve(): void {}
			disconnect(): void {}
		}
		const priorRO = (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
		(globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver =
			FakeRO as unknown as typeof ResizeObserver;
		try {
			let captured: EventStreamHandlers | undefined;
			vi.mocked(connectEvents).mockImplementation((handlers) => {
				captured = handlers;
				return () => {};
			});
			const store = makeStore();
			await store.start();
			if (!captured) throw new Error("connectEvents was not called");
			const el = mount(() => <SessionScreen store={store} sessionKey="k-ro" />);
			captured.onEnvelope({ seq: 1, key: "k-ro", event: { type: "agent_start" } });
			await new Promise((resolve) => setTimeout(resolve, 0));
			const chat = el.querySelector(".chat") as HTMLElement;
			const chatInner = el.querySelector(".chat-inner") as HTMLElement;
			let scrollHeight = 500;
			let clientHeight = 100;
			let scrollTop = 0;
			let scrollWrites = 0;
			Object.defineProperty(chat, "clientHeight", { configurable: true, get: () => clientHeight });
			Object.defineProperty(chat, "scrollHeight", { configurable: true, get: () => scrollHeight });
			Object.defineProperty(chat, "scrollTop", {
				configurable: true,
				get: () => scrollTop,
				set: (value: number) => {
					scrollTop = value;
					scrollWrites++;
				},
			});
			expect(observers.map((observer) => observer.observed)).toEqual([chatInner, chat]);

			// Flush any pending mount/revision pin FIRST, so the assertion below can
			// only be satisfied by the ResizeObserver-driven re-pin — not by a
			// leftover coalesced pin that would reach the new bottom regardless of
			// whether observeViewport/observeContent actually attached.
			await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

			// Parked at the bottom.
			chat.scrollTop = 400;
			chat.dispatchEvent(new Event("scroll", { bubbles: true }));
			scrollWrites = 0;

			// Content grows asynchronously (e.g. late syntax highlighting) with NO
			// new envelope — only the content observer fires. The transcript must
			// re-pin to the new bottom.
			const contentObserver = observers.find((observer) => observer.observed === chatInner);
			expect(contentObserver).toBeDefined();
			scrollHeight = 1000;
			contentObserver?.callback([], {} as ResizeObserver);
			await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
			expect(chat.scrollTop).toBe(1000);

			// A dock/composer resize changes only the viewport geometry. Its separate
			// observer must independently request the pin.
			const viewportObserver = observers.find((observer) => observer.observed === chat);
			expect(viewportObserver).toBeDefined();
			scrollWrites = 0;
			clientHeight = 200;
			viewportObserver?.callback([], {} as ResizeObserver);
			await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
			expect(scrollWrites).toBe(1);
			expect(chat.scrollTop).toBe(1000);
		} finally {
			(globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver = priorRO;
		}
	});
});

describe("session route identity", () => {
	function snapshot(key: string) {
		return {
			key,
			state: runtimeInfo(key).state,
			messages: [{ role: "assistant", content: [{ type: "text", text: `transcript for ${key}` }] }],
			backgroundAgents: [],
			barrierSeq: 0,
		};
	}

	async function startApp(mobile = false) {
		for (const key of ["route-a", "route-b", "route-c"]) evictComposerMemory(key);
		stubMobile(mobile);
		vi.mocked(api.hydrate)
			.mockClear()
			.mockImplementation(async (key) => snapshot(key));
		vi.mocked(api.fleet).mockResolvedValue({
			runtimes: [runtimeInfo("route-a"), runtimeInfo("route-b"), runtimeInfo("route-c")],
			diskSessions: [],
		});
		window.location.hash = "#/session/route-a";
		const element = mount(() => <App />);
		await vi.waitFor(() => expect(element.querySelector(".chat")?.textContent).toContain("transcript for route-a"));
		return element;
	}

	function navigate(element: HTMLElement, key: string) {
		const toggle = element.querySelector<HTMLButtonElement>(".fleet-sidebar-toggle")!;
		if (toggle.getAttribute("aria-expanded") === "false") toggle.click();
		const entry = [...element.querySelectorAll<HTMLButtonElement>(".fleet-sidebar-entry")].find(
			(button) => button.querySelector(".name")?.textContent === key.slice(0, 8),
		);
		if (!entry) throw new Error(`No sidebar entry for ${key}`);
		entry.click();
	}

	it.each([false, true])(
		"hydrates first-time sidebar destinations and isolates drafts (mobile=%s)",
		async (mobile) => {
			const element = await startApp(mobile);
			const composer = element.querySelector<HTMLTextAreaElement>(".composer textarea")!;
			composer.value = "draft for A";
			composer.dispatchEvent(new InputEvent("input", { bubbles: true }));
			const signalA = vi.mocked(api.hydrate).mock.calls.find(([key]) => key === "route-a")![1]!;
			navigate(element, "route-b");
			await vi.waitFor(() =>
				expect(element.querySelector(".chat")?.textContent).toContain("transcript for route-b"),
			);
			expect(signalA.aborted).toBe(true);
			expect(element.querySelector(".chat")?.textContent).not.toContain("transcript for route-a");
			expect(element.querySelector<HTMLTextAreaElement>(".composer textarea")?.value).toBe("");
			expect(element.querySelector(".fleet-sidebar.open")).toBeNull();
			navigate(element, "route-a");
			await vi.waitFor(() =>
				expect(element.querySelector<HTMLTextAreaElement>(".composer textarea")?.value).toBe("draft for A"),
			);
		},
	);

	it("disposes attachments and modals and does not continue an abandoned reload into another session", async () => {
		const urls = stubObjectUrls();
		const element = await startApp();
		const imageInput = element.querySelector<HTMLInputElement>('input[accept="image/*"]')!;
		Object.defineProperty(imageInput, "files", { value: [new File(["image"], "a.png", { type: "image/png" })] });
		imageInput.dispatchEvent(new Event("change", { bubbles: true }));
		expect(urls.createObjectURL).toHaveBeenCalledTimes(1);
		[...element.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "⋯")!.click();
		[...element.querySelectorAll<HTMLButtonElement>("button")]
			.find((button) => button.textContent === "rename")!
			.click();
		expect(element.querySelector('[role="dialog"]')).not.toBeNull();
		navigate(element, "route-b");
		await vi.waitFor(() => expect(element.querySelector(".chat")?.textContent).toContain("transcript for route-b"));
		expect(urls.revokeObjectURL).toHaveBeenCalledWith("blob:mock-1");
		expect(element.querySelector('img[src="blob:mock-1"]')).toBeNull();
		expect(element.querySelector('[role="dialog"]')).toBeNull();

		vi.mocked(api.commands).mockResolvedValue({
			commands: [{ name: "reload", source: "builtin", dashboard: true, description: "reload" }],
		});
		navigate(element, "route-a");
		await vi.waitFor(() => expect(element.querySelector(".chat")?.textContent).toContain("transcript for route-a"));
		let finishReload!: (value: { ok: true }) => void;
		vi.mocked(api.reload).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishReload = resolve;
				}),
		);
		await submitComposer(element.querySelector<HTMLTextAreaElement>(".composer textarea")!, "/reload");
		expect(finishReload).toBeTypeOf("function");
		navigate(element, "route-c");
		await vi.waitFor(() => expect(element.querySelector(".chat")?.textContent).toContain("transcript for route-c"));
		const hydrateCount = vi.mocked(api.hydrate).mock.calls.length;
		finishReload({ ok: true });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.hydrate).toHaveBeenCalledTimes(hydrateCount);
		expect(element.textContent).not.toContain("Reloaded extensions");
	});

	it("surfaces a destination hydration failure instead of showing the previous transcript", async () => {
		const element = await startApp();
		vi.mocked(api.hydrate).mockRejectedValueOnce(new Error("destination is unavailable"));
		navigate(element, "route-b");
		await vi.waitFor(() =>
			expect(element.querySelector(".banner-region")?.textContent).toContain("destination is unavailable"),
		);
		expect(element.querySelector(".chat")?.textContent).not.toContain("transcript for route-a");
	});

	it("does not remount the same identity on duplicate hash events", async () => {
		const element = await startApp();
		const composer = element.querySelector(".composer textarea");
		const count = vi.mocked(api.hydrate).mock.calls.length;
		window.dispatchEvent(new HashChangeEvent("hashchange"));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(element.querySelector(".composer textarea")).toBe(composer);
		expect(api.hydrate).toHaveBeenCalledTimes(count);
	});

	it("aborts abandoned hydration and ignores late details during rapid switching", async () => {
		const element = await startApp();
		let resolveB!: (value: ReturnType<typeof snapshot>) => void;
		let resolveBranch!: (value: { branch: string }) => void;
		vi.mocked(api.hydrate).mockImplementation(async (key) =>
			key === "route-b"
				? new Promise((resolve) => {
						resolveB = resolve;
					})
				: snapshot(key),
		);
		vi.mocked(api.branch).mockImplementation(async (key) =>
			key === "route-b"
				? new Promise((resolve) => {
						resolveBranch = resolve;
					})
				: { branch: "C-branch" },
		);
		navigate(element, "route-b");
		await vi.waitFor(() => expect(resolveB).toBeTypeOf("function"));
		const signalB = vi.mocked(api.hydrate).mock.calls.find(([key]) => key === "route-b")![1]!;
		navigate(element, "route-c");
		await vi.waitFor(() => expect(element.querySelector(".chat")?.textContent).toContain("transcript for route-c"));
		expect(signalB.aborted).toBe(true);
		resolveB(snapshot("route-b"));
		resolveBranch({ branch: "stale-B-branch" });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(element.querySelector(".chat")?.textContent).toContain("transcript for route-c");
		expect(element.textContent).not.toContain("stale-B-branch");
	});

	it("leaves a closed session directly for a fresh live view", async () => {
		let events!: EventStreamHandlers;
		vi.mocked(connectEvents).mockImplementation((handlers) => {
			events = handlers;
			return () => {};
		});
		const element = await startApp();
		events.onEnvelope({ seq: 1, key: "route-a", event: { type: "runtime_removed" } });
		await vi.waitFor(() => expect(element.textContent).toContain("session route-a was closed"));
		expect(element.querySelector(".chat")?.textContent).toContain("transcript for route-a");
		navigate(element, "route-b");
		await vi.waitFor(() => expect(element.querySelector(".chat")?.textContent).toContain("transcript for route-b"));
		expect(element.textContent).not.toContain("was closed");
		expect(getComposerDraft("route-a")).toBeUndefined();
		expect(element.querySelector<HTMLTextAreaElement>(".composer textarea")?.disabled).toBe(false);
	});

	it("keys subagent views by both parent and child and returns through the sidebar", async () => {
		const element = await startApp();
		vi.mocked(api.subagentMessages)
			.mockClear()
			.mockImplementation(async (_key, agentId) => ({
				agent: {
					agentId,
					agentType: "Explore",
					taskSummary: agentId,
					status: "running",
					startedAt: new Date(0).toISOString(),
				},
				messages: [{ role: "assistant", content: [{ type: "text", text: `child ${_key} ${agentId}` }] }],
			}));
		for (const [parent, child] of [
			["route-a", "child-a"],
			["route-a", "child-b"],
			["route-b", "child-b"],
		]) {
			window.location.hash = `#/session/${parent}/subagent/${child}`;
			window.dispatchEvent(new HashChangeEvent("hashchange"));
			await vi.waitFor(() =>
				expect(element.querySelector(".chat")?.textContent).toContain(`child ${parent} ${child}`),
			);
		}
		expect(api.subagentMessages).toHaveBeenCalledTimes(3);
		navigate(element, "route-c");
		await vi.waitFor(() => expect(element.querySelector(".chat")?.textContent).toContain("transcript for route-c"));
	});
});

describe("session fleet sidebar", () => {
	function sidebarStore(runtimes: RuntimeInfoDto[], sessions: Record<string, SessionViewState> = {}) {
		const base = makeStore() as any;
		return {
			...base,
			sessions,
			fleet: () => ({ runtimes, diskSessions: [] }),
			hydrateSession: vi.fn(async () => {}),
			refreshDiskSessions: vi.fn(async () => {}),
			removeRuntime: vi.fn(async () => {}),
			stopRuntime: vi.fn(async () => {}),
		};
	}

	function sidebarEntries(element: HTMLElement): HTMLElement[] {
		return [...element.querySelectorAll<HTMLElement>(".fleet-sidebar-entry")];
	}

	function sidebar(element: HTMLElement): HTMLElement | null {
		return element.querySelector(".fleet-sidebar");
	}

	it("shares all fleet card information and terminal-error overrides without nested actions", () => {
		const other = runtimeInfo("rich", "/home/test/project");
		other.state.model = { provider: "test", id: "summary-model" };
		other.state.contextUsage = { tokens: 200, contextWindow: 1000, percent: 20 };
		other.state.messageCount = 12;
		other.stats = { tokensTotal: 200, cost: 1.23 };
		other.needsAttention = true;
		other.lastAssistantText = "runtime fallback";
		other.backgroundAgents = ["running", "completed"].map((status, index) => ({
			agentId: `agent-${index}`,
			agentType: "Explore",
			taskSummary: "bounded summary",
			startedAt: new Date(0).toISOString(),
			status: status as "running" | "completed",
		}));
		const state = createSessionViewState("rich");
		applySessionEvent(state, {
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "fresh assistant preview" }],
			},
		});
		state.tasks = [
			{ title: "one", status: "completed" },
			{ title: "two", status: "pending" },
		];
		state.sessionName = "live name";
		state.lastError = "terminal failure";
		const fleet = mount(() => <FleetScreen store={sidebarStore([other], { rich: state })} />);
		const screen = mount(() => <SessionScreen store={sidebarStore([other], { rich: state })} sessionKey="current" />);
		const entry = sidebarEntries(screen)[0]!;
		for (const selector of [
			".session-title",
			".session-project",
			".attention-reason",
			".error-reason",
			".activity",
			".subagents",
			".session-meta",
		]) {
			expect(entry.querySelector(selector)?.textContent).toBe(
				fleet.querySelector(`.session-card ${selector}`)?.textContent,
			);
		}
		for (const value of [
			"live name",
			"~/project",
			"fresh assistant preview",
			"terminal failure",
			"1 running · 1 done",
			"bounded summary",
			"tasks 1/2",
			"test/summary-model",
			"ctx 20%",
			"$1.23",
			"12 msgs",
		]) {
			expect(entry.textContent).toContain(value);
		}
		expect(entry.querySelector(".chip-error")).not.toBeNull();
		expect(entry.classList.contains("error")).toBe(true);
		expect(entry.querySelector("button, a, input")).toBeNull();
		expect(entry.textContent).not.toContain("stop runtime");
	});

	it("uses bounded previews for unvisited sessions and preserves activity precedence", () => {
		const other = runtimeInfo("preview");
		other.lastAssistantText = "r".repeat(240);
		const [sessions, setSessions] = createStore<Record<string, SessionViewState>>({});
		const screen = mount(() => <SessionScreen store={sidebarStore([other], sessions)} sessionKey="current" />);
		const preview = () => sidebarEntries(screen)[0]?.querySelector(".activity")?.textContent;
		expect(preview()).toBe("r".repeat(200));
		const state = createSessionViewState("preview");
		applySessionEvent(state, {
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "live text" }] },
		});
		setSessions("preview", state);
		expect(preview()).toBe("live text");
		setSessions("preview", "suggestedCommand", "npm test");
		expect(preview()).toBe("suggested next: npm test");
		setSessions("preview", "workingText", "reading files");
		expect(preview()).toBe("▸ reading files");
		const meta = sidebarEntries(screen)[0]?.querySelector(".session-meta")?.textContent;
		expect(meta).not.toContain("ctx");
		expect(meta).not.toContain("$");
		expect(meta).not.toContain("tasks");
	});

	it.each([false, true])("aggregates only other-session severity on main/subagent views (subagent=%s)", (subagent) => {
		const current = runtimeInfo("current");
		current.error = "excluded error";
		const [runtimes, setRuntimes] = createSignal([current, runtimeInfo("other")]);
		const [sessions, setSessions] = createStore<Record<string, SessionViewState>>({
			current: createSessionViewState("current"),
			other: createSessionViewState("other"),
		});
		const store = { ...sidebarStore([], sessions), fleet: () => ({ runtimes: runtimes(), diskSessions: [] }) };
		const element = mount(() =>
			subagent ? (
				<SubagentScreen store={store} sessionKey="current" agentId="child" />
			) : (
				<SessionScreen store={store} sessionKey="current" />
			),
		);
		const toggle = element.querySelector<HTMLButtonElement>(".fleet-sidebar-toggle")!;
		expect(toggle.getAttribute("data-status")).toBeNull();
		toggle.click();
		expect(toggle.getAttribute("data-status")).toBe("idle");
		for (const status of ["running", "attention", "error", "idle"] as const) {
			const other = runtimeInfo("other");
			other.state.isStreaming = status === "running";
			other.needsAttention = status === "attention";
			other.error = status === "error" ? "failure" : undefined;
			setRuntimes([current, other]);
			expect(toggle.getAttribute("data-status")).toBe(status);
			expect(toggle.getAttribute("aria-label")).toContain(status === "attention" ? "needs attention" : status);
		}
		setSessions("other", "lastError", "local failure");
		expect(toggle.getAttribute("data-status")).toBe("error");
		setSessions("other", "lastError", undefined);
		expect(toggle.getAttribute("data-status")).toBe("idle");
		toggle.click();
		expect(toggle.getAttribute("data-status")).toBeNull();
		setRuntimes([current]);
		expect(element.querySelector(".fleet-sidebar-toggle")).toBeNull();
	});

	it("shows stats refresh failures alongside the last-good card values", () => {
		const other = runtimeInfo("other");
		other.stats = { tokensTotal: 10, cost: 2.5 };
		const [error, setError] = createSignal<string>();
		const store = { ...sidebarStore([other]), fleetStatsError: error };
		const element = mount(() => <SessionScreen store={store} sessionKey="current" />);
		setError("offline");
		expect(sidebar(element)?.querySelector("output")?.textContent).toContain("Stats refresh failed: offline");
		expect(sidebarEntries(element)[0]?.textContent).toContain("$2.50");
		setError(undefined);
		expect(sidebar(element)?.querySelector("output")).toBeNull();
	});

	it("lists the other live sessions with live chips and excludes the viewed session", () => {
		const current = runtimeInfo("current", "/home/test/a");
		current.state.sessionName = "current session";
		const other = runtimeInfo("other", "/home/test/b");
		other.state.sessionName = "other session";
		other.state.isStreaming = true;
		other.backgroundAgents = [
			{
				agentId: "bg1",
				agentType: "Explore",
				taskSummary: "scan things",
				startedAt: new Date().toISOString(),
				status: "running",
			},
		];
		const el = mount(() => <SessionScreen store={sidebarStore([current, other])} sessionKey="current" />);

		const elSidebar = sidebar(el);
		expect(elSidebar).not.toBeNull();
		expect(elSidebar?.classList.contains("collapsed")).toBe(false);
		const entryList = sidebarEntries(el);
		expect(entryList).toHaveLength(1);
		expect(entryList[0]?.querySelector(".chip-running")?.textContent).toContain("running");
		expect(entryList[0]?.textContent).toContain("other session");
		expect(entryList[0]?.textContent).toContain("⚡ 1 running · 0 done");
		// The viewed session is excluded even though its name shows in the header.
		expect(el.querySelector("header.session-bar .title")?.textContent).toContain("current session");
		expect(elSidebar?.textContent).not.toContain("current session");
		// Sidebar visibility stays in the bottom stats row, separate from back navigation.
		expect(el.querySelector(".session-summary-row > button.fleet-sidebar-toggle")).not.toBeNull();
		expect(el.querySelector(".session-navigation > a.back")?.getAttribute("href")).toBe("#/");
		expect(el.querySelector(".session-header-actions .session-connection-indicator")).not.toBeNull();
		expect(el.querySelector(".session-header-actions .chrome-toggle")?.textContent).toContain("details");
		expect(el.querySelector(".session-controls .model-switcher")).not.toBeNull();
	});

	it.each(["session", "subagent"] as const)(
		"keeps %s notices in the transcript column and the fleet toggle in the bottom row",
		(screen) => {
			const session = createSessionViewState("current");
			session.toasts = [{ id: 1, text: "Session-local warning", tone: "warning" }];
			const store = sidebarStore([runtimeInfo("current", "/a"), runtimeInfo("other", "/b")], { current: session });
			const el = mount(() =>
				screen === "session" ? (
					<SessionScreen store={store} sessionKey="current" />
				) : (
					<SubagentScreen store={store} sessionKey="current" agentId="child" />
				),
			);
			const main = el.querySelector(".session-main")!;
			expect(main.firstElementChild?.classList.contains("banner-region")).toBe(true);
			expect(main.querySelector(".banner-text")?.textContent).toBe("Session-local warning");
			expect(el.querySelector(".session-screen > .banner-region")).toBeNull();
			expect(el.querySelector(".session-summary-row > .fleet-sidebar-toggle")).not.toBeNull();
			expect(el.querySelector(".session-navigation > .back")?.getAttribute("href")).toBe(
				screen === "session" ? "#/" : "#/session/current",
			);
			expect(el.querySelector(".session-header-actions .fleet-sidebar-toggle")).toBeNull();
		},
	);

	it.each([false, true])("keeps the bottom-row toggle usable with collapsed details (mobile=%s)", (mobile) => {
		stubMobile(mobile);
		const store = sidebarStore([runtimeInfo("current", "/a"), runtimeInfo("other", "/b")]);
		const el = mount(() => <SessionScreen store={store} sessionKey="current" />);
		expect(el.querySelector(".session-summary-row .stats-trigger")).not.toBeNull();
		expect(el.querySelector(".session-navigation .fleet-sidebar-toggle")).toBeNull();
		el.querySelector<HTMLButtonElement>('.session-header-actions button[title="hide session details"]')!.click();
		expect(el.querySelector(".stats-trigger")).toBeNull();
		expect(el.querySelector(".session-controls")).toBeNull();
		const toggle = el.querySelector<HTMLButtonElement>(".session-summary-row > .fleet-sidebar-toggle")!;
		expect(toggle).not.toBeNull();
		const wasExpanded = toggle.getAttribute("aria-expanded");
		toggle.click();
		expect(toggle.getAttribute("aria-expanded")).not.toBe(wasExpanded);
		if (mobile) expect(el.querySelector(".fleet-sidebar.open")).not.toBeNull();
		else expect(el.querySelector(".fleet-sidebar.collapsed")).not.toBeNull();
	});

	it("keeps the closed mobile drawer inaccessible and manages focus while open", () => {
		stubMobile(true);
		const store = sidebarStore([runtimeInfo("current", "/a"), runtimeInfo("other", "/b")]);
		const el = mount(() => <SessionScreen store={store} sessionKey="current" />);
		const toggle = el.querySelector<HTMLButtonElement>(".fleet-sidebar-toggle")!;
		const drawer = sidebar(el)!;
		expect(drawer.getAttribute("aria-hidden")).toBe("true");
		expect(drawer.inert).toBe(true);
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(toggle.getAttribute("aria-controls")).toBe(drawer.id);
		toggle.focus();
		toggle.click();
		const close = el.querySelector<HTMLButtonElement>(".fleet-sidebar-close")!;
		const last = sidebarEntries(el).at(-1)!;
		expect(drawer.inert).toBe(false);
		expect(drawer.getAttribute("aria-hidden")).toBe("false");
		expect(drawer.getAttribute("role")).toBe("dialog");
		expect(drawer.getAttribute("aria-modal")).toBe("true");
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(document.activeElement).toBe(close);
		close.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }),
		);
		expect(document.activeElement).toBe(last);
		last.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
		expect(document.activeElement).toBe(close);
		close.click();
		expect(drawer.inert).toBe(true);
		expect(document.activeElement).toBe(toggle);
	});

	it.each([false, true])(
		"keeps desktop collapse %s independent of reactive breakpoints on both screens",
		(collapsed) => {
			const media = stubMobile(false);
			setSessionSidebarCollapsed(collapsed);
			const store = sidebarStore([runtimeInfo("parent", "/a"), runtimeInfo("other", "/b")], {
				parent: populatedSession("parent"),
			});
			for (const screen of ["session", "subagent"]) {
				const { container: el, dispose } = mountDisposable(() =>
					screen === "session" ? (
						<SessionScreen store={store} sessionKey="parent" />
					) : (
						<SubagentScreen store={store} sessionKey="parent" agentId="bg1" />
					),
				);
				try {
					const toggle = el.querySelector<HTMLButtonElement>(".fleet-sidebar-toggle")!;
					expect(sidebar(el)?.classList.contains("collapsed")).toBe(collapsed);
					media.resize(true);
					expect(sidebar(el)?.classList.contains("collapsed")).toBe(false);
					expect(sidebar(el)?.classList.contains("open")).toBe(false);
					toggle.click();
					expect(sidebar(el)?.classList.contains("open")).toBe(true);
					expect(el.querySelector(".fleet-sidebar-scrim")).not.toBeNull();
					media.resize(false);
					expect(sidebar(el)?.classList.contains("collapsed")).toBe(collapsed);
					expect(sidebar(el)?.classList.contains("open")).toBe(false);
					expect(el.querySelector(".fleet-sidebar-scrim")).toBeNull();
					media.resize(true);
					expect(sidebar(el)?.classList.contains("open")).toBe(false);
					expect(toggle.getAttribute("aria-expanded")).toBe("false");
					media.resize(false);
				} finally {
					dispose();
					el.remove();
				}
			}
			const changeListeners = media.addEventListener.mock.calls.filter(([type]) => type === "change");
			expect(changeListeners).toHaveLength(2);
			for (const [, listener] of changeListeners)
				expect(media.removeEventListener).toHaveBeenCalledWith("change", listener);
		},
	);

	it("Escape closes only the drawer while a question is pending, then resumes normal wizard shortcuts", async () => {
		stubMobile(true);
		const session = createSessionViewState("current");
		session.uiRequests = [
			{
				id: "ask-sidebar",
				method: "ask",
				questions: [
					{ question: "First?", options: ["A", "B"] },
					{ question: "Second?", options: ["C", "D"] },
				],
			},
		];
		const store = sidebarStore([runtimeInfo("current", "/a"), runtimeInfo("other", "/b")], { current: session });
		const el = mount(() => <SessionScreen store={store} sessionKey="current" />);
		vi.mocked(api.abort).mockClear();
		vi.mocked(api.extensionUiResponse).mockClear();
		const toggle = el.querySelector<HTMLButtonElement>(".fleet-sidebar-toggle")!;
		toggle.focus();
		toggle.click();
		const close = el.querySelector<HTMLButtonElement>(".fleet-sidebar-close")!;
		close.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true }));
		expect(el.querySelector<HTMLInputElement>(".ask-option input")?.checked).toBe(false);
		close.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(sidebar(el)?.classList.contains("open")).toBe(false);
		expect(el.querySelector(".fleet-sidebar-scrim")).toBeNull();
		expect(api.abort).not.toHaveBeenCalled();
		expect(api.extensionUiResponse).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(toggle);
		// The removed listener must not swallow the next, intentional Escape.
		toggle.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(api.abort).toHaveBeenCalledWith("current");
	});

	it("removes Escape listeners on close and unmount, including after repeated opens", () => {
		stubMobile(true);
		const store = sidebarStore([runtimeInfo("current", "/a"), runtimeInfo("other", "/b")]);
		const add = vi.spyOn(document, "addEventListener");
		const remove = vi.spyOn(document, "removeEventListener");
		const { container: el, dispose } = mountDisposable(() => <SessionScreen store={store} sessionKey="current" />);
		try {
			const toggle = el.querySelector<HTMLButtonElement>(".fleet-sidebar-toggle")!;
			for (let i = 0; i < 2; i++) {
				toggle.click();
				const listener = add.mock.calls.filter(([type]) => type === "keydown").at(-1)?.[1];
				expect(listener).toBeTypeOf("function");
				const escapeEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
				document.dispatchEvent(escapeEvent);
				expect(escapeEvent.defaultPrevented).toBe(true);
				expect(sidebar(el)?.classList.contains("open")).toBe(false);
				expect(remove).toHaveBeenCalledWith("keydown", listener);
				const closedEscape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
				document.dispatchEvent(closedEscape);
				expect(closedEscape.defaultPrevented).toBe(false);
			}
			toggle.click();
			const listener = add.mock.calls.filter(([type]) => type === "keydown").at(-1)?.[1];
			dispose();
			expect(remove).toHaveBeenCalledWith("keydown", listener);
			const escapeEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
			document.dispatchEvent(escapeEvent);
			expect(escapeEvent.defaultPrevented).toBe(false);
		} finally {
			dispose();
			el.remove();
			add.mockRestore();
			remove.mockRestore();
		}
	});

	it("maps each runtime state to its chip and emphasis class", () => {
		const mk = (key: string, cwd: string): RuntimeInfoDto => {
			const runtime = runtimeInfo(key, cwd);
			runtime.state.sessionName = `${key} session`;
			return runtime;
		};
		const idle = mk("idle", "/home/test/1");
		const running = mk("running", "/home/test/2");
		running.state.isStreaming = true;
		const attention = mk("attention", "/home/test/3");
		attention.needsAttention = true;
		const error = mk("error", "/home/test/4");
		error.error = "provider failed";

		const el = mount(() => (
			<SessionScreen
				store={sidebarStore([idle, running, attention, error, runtimeInfo("current", "/home/test/0")])}
				sessionKey="current"
			/>
		));
		const byName = (name: string) =>
			sidebarEntries(el).find((entry) => entry.querySelector(".name")?.textContent === `${name} session`);

		expect(byName("idle")?.querySelector(".chip-idle")?.textContent).toContain("idle");
		expect(byName("idle")?.className).not.toContain("attention");
		expect(byName("running")?.querySelector(".chip-running")?.textContent).toContain("running");
		expect(byName("attention")?.querySelector(".chip-attention")?.textContent).toContain("needs attention");
		expect(byName("attention")?.classList.contains("attention")).toBe(true);
		expect(byName("error")?.querySelector(".chip-error")?.textContent).toContain("error");
		expect(byName("error")?.classList.contains("error")).toBe(true);
	});

	it("orders entries by cwd then createdAt regardless of initial attention or activity", () => {
		const base = Date.parse("2026-01-01T00:00:00Z");
		const mk = (key: string, cwd: string, createdAt: number): RuntimeInfoDto => {
			const runtime = runtimeInfo(key, cwd);
			runtime.state.sessionName = key;
			runtime.createdAt = new Date(createdAt).toISOString();
			runtime.lastActivity = new Date(createdAt + 60_000).toISOString();
			return runtime;
		};
		const aSession = mk("a-session", "/home/test/a", base + 2000);
		aSession.lastActivity = new Date(base + 9000).toISOString(); // newest activity overall
		const bEarly = mk("b-early", "/home/test/b", base + 1000);
		const bLate = mk("b-late", "/home/test/b", base + 3000);
		bLate.needsAttention = true; // attention must not move it up

		const el = mount(() => <SessionScreen store={sidebarStore([bLate, aSession, bEarly])} sessionKey="current" />);
		const names = sidebarEntries(el).map((entry) => entry.querySelector(".name")?.textContent);
		expect(names).toEqual(["a-session", "b-early", "b-late"]);
	});

	it("navigates to the clicked session", async () => {
		const other = runtimeInfo("target", "/home/test/target");
		other.state.sessionName = "target session";
		const store = sidebarStore([runtimeInfo("current", "/home/test/a"), other]);
		const el = mount(() => <SessionScreen store={store} sessionKey="current" />);
		sidebarEntries(el)[0]?.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(window.location.hash).toBe("#/session/target");
	});

	it("collapses and re-expands from the toggle, persisting the preference", () => {
		setSessionSidebarCollapsed(false);
		const store = sidebarStore([runtimeInfo("current", "/home/test/a"), runtimeInfo("other", "/home/test/b")]);
		const el = mount(() => <SessionScreen store={store} sessionKey="current" />);
		const toggle = el.querySelector("button.fleet-sidebar-toggle");
		if (!toggle) throw new Error("sidebar toggle missing");

		expect(sidebar(el)?.classList.contains("collapsed")).toBe(false);
		expect(toggle.textContent).toContain("fleet ◂");
		toggle.click();
		expect(sidebar(el)?.classList.contains("collapsed")).toBe(true);
		expect(window.localStorage.getItem(SESSION_SIDEBAR_COLLAPSED_KEY)).toBe("true");
		expect(toggle.textContent).toContain("fleet ▸");
		toggle.click();
		expect(sidebar(el)?.classList.contains("collapsed")).toBe(false);
		expect(window.localStorage.getItem(SESSION_SIDEBAR_COLLAPSED_KEY)).toBe("false");
	});

	it("restores the persisted collapsed state on a fresh mount", () => {
		setSessionSidebarCollapsed(true);
		const store = sidebarStore([runtimeInfo("current", "/home/test/a"), runtimeInfo("other", "/home/test/b")]);
		const el = mount(() => <SessionScreen store={store} sessionKey="current" />);
		expect(sidebar(el)?.classList.contains("collapsed")).toBe(true);
	});

	it("renders no sidebar and no toggle when there are no other live sessions", () => {
		const store = sidebarStore([runtimeInfo("current", "/home/test/a")]);
		const el = mount(() => <SessionScreen store={store} sessionKey="current" />);
		expect(sidebar(el)).toBeNull();
		expect(el.querySelector("button.fleet-sidebar-toggle")).toBeNull();
		// The transcript chrome still renders inside the new body wrapper.
		expect(el.querySelector(".session-body .session-main main.chat")).not.toBeNull();
		expect(el.querySelector(".session-body .session-main footer.dock")).not.toBeNull();
	});

	it("shows the sidebar on the subagent drill-in with the parent excluded", () => {
		const parent = runtimeInfo("parent", "/home/test/a");
		parent.state.sessionName = "parent session";
		const other = runtimeInfo("other", "/home/test/b");
		other.state.sessionName = "other session";
		const store = sidebarStore([parent, other], { parent: populatedSession("parent") });
		const el = mount(() => <SubagentScreen store={store} sessionKey="parent" agentId="bg1" />);

		const elSidebar = sidebar(el);
		expect(elSidebar).not.toBeNull();
		expect(sidebarEntries(el)).toHaveLength(1);
		expect(elSidebar?.textContent).toContain("other session");
		expect(elSidebar?.textContent).not.toContain("parent session");
		expect(el.querySelector("button.fleet-sidebar-toggle")).not.toBeNull();
	});

	it("reflects newly spawned runtimes from fleet_snapshot without a manual refresh", async () => {
		const current = runtimeInfo("current", "/home/test/a");
		vi.mocked(api.fleet).mockResolvedValueOnce({ runtimes: [current], diskSessions: [] });
		let captured: EventStreamHandlers | undefined;
		vi.mocked(connectEvents).mockImplementation((handlers) => {
			captured = handlers;
			return () => {};
		});
		const store = makeStore();
		await store.start();
		const el = mount(() => <SessionScreen store={store} sessionKey="current" />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(sidebarEntries(el)).toHaveLength(0);

		const arrived = runtimeInfo("arrived", "/home/test/b");
		arrived.state.sessionName = "arrived session";
		if (!captured?.onEnvelope) throw new Error("envelope handler missing");
		const snapshot = (runtime: RuntimeInfoDto) => ({
			key: runtime.key,
			cwd: runtime.cwd,
			state: runtime.state,
			backgroundAgents: runtime.backgroundAgents,
			needsAttention: runtime.needsAttention,
			...(runtime.error === undefined ? {} : { error: runtime.error }),
			createdAt: runtime.createdAt,
			lastActivity: runtime.lastActivity,
		});
		captured.onEnvelope({
			seq: 1,
			key: "",
			event: { type: "fleet_snapshot", runtimes: [snapshot(current), snapshot(arrived)] },
		});
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(sidebarEntries(el)).toHaveLength(1);
		expect(sidebarEntries(el)[0]?.textContent).toContain("arrived session");
		store.stop();
	});

	it("updates existing chips without reordering, and tears down an open drawer when the last other runtime disappears", async () => {
		stubMobile(true);
		const current = runtimeInfo("current", "/current");
		const alpha = runtimeInfo("alpha", "/a");
		alpha.state.sessionName = "alpha";
		alpha.state.isStreaming = true;
		const beta = runtimeInfo("beta", "/b");
		beta.state.sessionName = "beta";
		vi.mocked(api.fleet).mockResolvedValueOnce({ runtimes: [current, beta, alpha], diskSessions: [] });
		let captured: EventStreamHandlers | undefined;
		vi.mocked(connectEvents).mockImplementation((handlers) => {
			captured = handlers;
			return () => {};
		});
		const store = makeStore();
		await store.start();
		const el = mount(() => <SessionScreen store={store} sessionKey="current" />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		let seq = 0;
		const snapshot = (runtimes: RuntimeInfoDto[]) => {
			if (!captured?.onEnvelope) throw new Error("envelope handler missing");
			captured.onEnvelope({ seq: ++seq, key: "", event: { type: "fleet_snapshot", runtimes } });
		};
		const names = () => sidebarEntries(el).map((entry) => entry.querySelector(".name")?.textContent);
		try {
			expect(names()).toEqual(["alpha", "beta"]);
			expect(sidebarEntries(el)[0]?.querySelector(".chip-running")).not.toBeNull();
			expect(sidebarEntries(el)[1]?.querySelector(".chip-idle")).not.toBeNull();
			el.querySelector<HTMLButtonElement>(".fleet-sidebar-toggle")!.click();
			const close = el.querySelector<HTMLButtonElement>(".fleet-sidebar-close")!;
			expect(document.activeElement).toBe(close);
			snapshot([
				current,
				{ ...beta, needsAttention: true, lastActivity: new Date().toISOString() },
				{ ...alpha, state: { ...alpha.state, isStreaming: false } },
			]);
			expect(names()).toEqual(["alpha", "beta"]);
			expect(sidebarEntries(el)[0]?.querySelector(".chip-idle")).not.toBeNull();
			expect(sidebarEntries(el)[1]?.querySelector(".chip-attention")).not.toBeNull();
			expect(sidebarEntries(el)[1]?.classList.contains("attention")).toBe(true);
			expect(document.activeElement).toBe(close); // Fleet churn cannot steal initial focus.
			snapshot([current, beta, { ...alpha, error: "provider failed" }]);
			expect(names()).toEqual(["alpha", "beta"]);
			expect(sidebarEntries(el)[0]?.querySelector(".chip-error")).not.toBeNull();
			expect(sidebarEntries(el)[0]?.classList.contains("error")).toBe(true);
			expect(sidebarEntries(el)[1]?.querySelector(".chip-idle")).not.toBeNull();
			expect(sidebarEntries(el)[1]?.classList.contains("attention")).toBe(false);
			snapshot([current, beta]);
			expect(names()).toEqual(["beta"]);
			expect(sidebar(el)?.classList.contains("open")).toBe(true);
			snapshot([current]);
			expect(sidebar(el)).toBeNull();
			expect(el.querySelector(".fleet-sidebar-scrim")).toBeNull();
			expect(el.querySelector(".fleet-sidebar-toggle")).toBeNull();
			expect(el.querySelector(".chat")).not.toBeNull();
			expect(el.querySelector(".composer textarea")).not.toBeNull();
			const escapeEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
			document.dispatchEvent(escapeEvent);
			expect(escapeEvent.defaultPrevented).toBe(false);
			// A new runtime must not resurrect the previous runtime's open overlay.
			snapshot([current, beta]);
			expect(sidebar(el)?.classList.contains("open")).toBe(false);
			expect(el.querySelector(".fleet-sidebar-scrim")).toBeNull();
		} finally {
			store.stop();
		}
	});

	it("on mobile starts hidden, opens as an overlay with a scrim, and entry taps navigate and close", () => {
		stubMobile(true);
		setSessionSidebarCollapsed(true); // the desktop preference must not apply on mobile
		const store = sidebarStore([runtimeInfo("current", "/home/test/a"), runtimeInfo("other", "/home/test/b")]);
		const el = mount(() => <SessionScreen store={store} sessionKey="current" />);
		const toggle = el.querySelector("button.fleet-sidebar-toggle");
		if (!toggle) throw new Error("sidebar toggle missing");

		// Hidden by default regardless of the desktop collapse preference.
		expect(sidebar(el)).not.toBeNull();
		expect(sidebar(el)?.classList.contains("collapsed")).toBe(false);
		expect(sidebar(el)?.classList.contains("open")).toBe(false);
		expect(el.querySelector(".fleet-sidebar-scrim")).toBeNull();

		// The toggle opens the overlay with a scrim.
		toggle.click();
		expect(sidebar(el)?.classList.contains("open")).toBe(true);
		expect(el.querySelector(".fleet-sidebar-scrim")).not.toBeNull();

		// A scrim tap closes the overlay.
		el.querySelector(".fleet-sidebar-scrim")?.click();
		expect(sidebar(el)?.classList.contains("open")).toBe(false);
		expect(el.querySelector(".fleet-sidebar-scrim")).toBeNull();

		// An entry tap navigates and closes the overlay.
		toggle.click();
		sidebarEntries(el)[0]?.click();
		expect(window.location.hash).toBe("#/session/other");
		expect(sidebar(el)?.classList.contains("open")).toBe(false);
		expect(el.querySelector(".fleet-sidebar-scrim")).toBeNull();
	});
});

describe("screen smoke tests", () => {
	it("fleet renders (empty state)", () => {
		const store = makeStore();
		const el = mount(() => <FleetScreen store={store} />);
		expect(el.textContent).toContain("fleet");
		expect(el.textContent).toContain("No sessions yet");
	});

	it("fleet creates a new session without leaving the fleet", async () => {
		const store = makeStore() as any;
		const upsertRuntime = vi.fn();
		const refreshDiskSessions = vi.fn(async () => {});
		const navigate = vi.fn();
		const el = mount(() => <FleetScreen store={{ ...store, upsertRuntime, refreshDiskSessions, navigate }} />);

		[...el.querySelectorAll("button")].find((button) => button.textContent?.includes("new session"))?.click();
		const cwd = el.querySelector<HTMLInputElement>("#new-session-cwd");
		if (!cwd) throw new Error("new-session cwd input missing");
		cwd.value = "/workspace/new-project";
		cwd.dispatchEvent(new InputEvent("input", { bubbles: true }));
		[...el.querySelectorAll("button")].find((button) => button.textContent === "start session")?.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.createRuntime).toHaveBeenCalledWith("/workspace/new-project", { firstPrompt: undefined });
		expect(upsertRuntime).toHaveBeenCalledWith(expect.objectContaining({ key: "new-key" }));
		expect(refreshDiskSessions).toHaveBeenCalledOnce();
		expect(navigate).not.toHaveBeenCalled();
		expect(el.querySelector(".modal")).toBeNull();
	});

	it("fleet starts a new session in home when the project path is blank", async () => {
		const store = makeStore() as any;
		const upsertRuntime = vi.fn();
		const refreshDiskSessions = vi.fn(async () => {});
		vi.mocked(api.createRuntime).mockClear();
		const el = mount(() => <FleetScreen store={{ ...store, upsertRuntime, refreshDiskSessions }} />);

		[...el.querySelectorAll("button")].find((button) => button.textContent?.includes("new session"))?.click();
		const cwd = el.querySelector<HTMLInputElement>("#new-session-cwd");
		if (!cwd) throw new Error("new-session cwd input missing");
		expect(cwd.placeholder).toBe("~/");
		const start = Array.from(el.querySelectorAll("button")).find(
			(button) => button.textContent === "start session",
		) as HTMLButtonElement;
		expect(start.disabled).toBe(false);

		start.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.createRuntime).toHaveBeenCalledWith("", { firstPrompt: undefined });
		expect(el.querySelector(".modal")).toBeNull();
	});

	it("fleet passes a home alias through for server-side expansion", async () => {
		const store = makeStore() as any;
		const upsertRuntime = vi.fn();
		const refreshDiskSessions = vi.fn(async () => {});
		vi.mocked(api.createRuntime).mockClear();
		const el = mount(() => <FleetScreen store={{ ...store, upsertRuntime, refreshDiskSessions }} />);

		[...el.querySelectorAll("button")].find((button) => button.textContent?.includes("new session"))?.click();
		const cwd = el.querySelector<HTMLInputElement>("#new-session-cwd");
		if (!cwd) throw new Error("new-session cwd input missing");
		cwd.value = "~/project";
		cwd.dispatchEvent(new InputEvent("input", { bubbles: true }));
		[...el.querySelectorAll("button")].find((button) => button.textContent === "start session")?.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.createRuntime).toHaveBeenCalledWith("~/project", { firstPrompt: undefined });
	});

	it("fleet renders a terminal provider error chip and reason", () => {
		const store = makeStore() as any;
		const runtime = runtimeInfo("provider-error");
		runtime.error = "provider API unavailable";
		runtime.needsAttention = true;
		const fakeStore = {
			...store,
			sessions: {},
			fleet: () => ({ runtimes: [runtime], diskSessions: [] }),
		};

		const el = mount(() => <FleetScreen store={fakeStore} />);

		expect(el.querySelector(".session-card .chip-error")?.textContent).toContain("error");
		expect(el.querySelector(".error-reason")?.textContent).toBe("provider API unavailable");
	});

	it("fleet treats retry backoff as running work", () => {
		const store = makeStore() as any;
		const runtime = runtimeInfo("retrying");
		runtime.state.isRetrying = true;
		runtime.state.retryAttempt = 1;
		const fakeStore = {
			...store,
			sessions: {},
			fleet: () => ({ runtimes: [runtime], diskSessions: [] }),
		};

		const el = mount(() => <FleetScreen store={fakeStore} />);

		expect(el.querySelector(".session-card .chip-running")?.textContent).toContain("running");
	});

	it("session view renders with a populated transcript and session info bar", async () => {
		vi.mocked(api.branch).mockResolvedValue({ branch: "feature/info" });
		vi.mocked(api.dailyCost).mockResolvedValue({ cost: 1.25, main: 1.0, subagent: 0.25 });
		vi.mocked(api.performance).mockResolvedValue({
			models: [
				performanceSummary({ rolling: { count: 4 }, delta: { baselineCount: 4, recentCount: 4 } }),
				performanceSummary({ modelId: "other-model", rolling: { median: 99 } }),
			],
		});
		const store = makeStore() as any;
		// Inject session state directly (store internals sync from the reducer).
		const session = populatedSession("k1");
		// Render with the raw state injected through a wrapper store object.
		const fakeStore = {
			...store,
			sessions: { k1: session },
			fleet: () => ({
				runtimes: [
					{
						key: "k1",
						cwd: "/home/test/software/dreb",
						state: {
							sessionId: "s1",
							sessionName: "test session",
							thinkingLevel: "medium",
							isStreaming: true,
							isCompacting: false,
							steeringMode: "all",
							followUpMode: "all",
							autoCompactionEnabled: true,
							messageCount: 3,
							pendingMessageCount: 0,
							model: { provider: "test", id: "test-model" },
							usingSubscription: true,
							contextUsage: { tokens: 50000, contextWindow: 200000, percent: 25 },
						},
						backgroundAgents: [],
						needsAttention: false,
						createdAt: new Date().toISOString(),
						lastActivity: new Date().toISOString(),
					},
				],
				diskSessions: [],
			}),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k1" />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(el.textContent).toContain("hello world");
		expect(el.textContent).toContain("edit");
		expect(el.textContent).toContain("task one");
		expect(el.textContent).toContain("steer");
		expect(el.textContent).toContain("follow-up");
		expect(el.textContent).toContain("■ stop");
		expect(el.textContent).toContain("ctx");
		expect(el.textContent).toContain("~/software/dreb (feature/info) • test session");
		expect(el.textContent).toContain("↑1.2k ↓45k W12");
		expect(el.textContent).toContain("$0.420 (sub), today: $1.25");
		expect(el.textContent).toContain("~42 tok/s [4] · 10% ↑ median [4]");
		expect(el.textContent).not.toContain("99 tok/s");
		expect(el.textContent).toContain("test/test-model");
		expect(el.textContent).toContain("scan things");
		// Suggest-next chip
		expect(el.textContent).toContain("/skill:test");
	});

	it("shows sub-agent cost when the parent session cost is zero", async () => {
		vi.mocked(api.stats).mockResolvedValue({
			sessionId: "s1",
			userMessages: 0,
			assistantMessages: 0,
			toolCalls: 0,
			toolResults: 0,
			totalMessages: 0,
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
			subagentCost: 0.75,
		});
		vi.mocked(api.dailyCost).mockResolvedValue({ cost: 0.75, main: 0, subagent: 0.75 });
		const store = makeStore() as any;
		const session = populatedSession("zero-parent-cost");
		const fakeStore = {
			...store,
			sessions: { "zero-parent-cost": session },
			fleet: () => ({
				runtimes: [
					{
						key: "zero-parent-cost",
						cwd: "/home/test/project",
						state: {
							sessionId: "s1",
							thinkingLevel: "off",
							isStreaming: false,
							isCompacting: false,
							steeringMode: "all",
							followUpMode: "all",
							autoCompactionEnabled: true,
							messageCount: 0,
							pendingMessageCount: 0,
							usingSubscription: false,
						},
						backgroundAgents: [],
						needsAttention: false,
						createdAt: new Date().toISOString(),
						lastActivity: new Date().toISOString(),
					},
				],
				diskSessions: [],
			}),
			hydrateSession: async () => {},
		};

		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="zero-parent-cost" />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain("$0.000 + $0.750 subs");
	});

	it("keeps mounted header details live and refreshes context when compaction ends", async () => {
		const baseStore = makeStore() as any;
		const session = createSessionViewState("live");
		session.compacting = true;
		const [sessions, setSessions] = createStore({ live: session });
		const runtime = runtimeInfo("live");
		runtime.state.model = { provider: "test", id: "old-model" };
		runtime.state.contextUsage = { tokens: null, contextWindow: 200_000, percent: null };
		const [fleet, setFleet] = createSignal({ runtimes: [runtime], diskSessions: [] });
		const detailStats = (tokens: number, percent: number) => ({
			sessionId: "live",
			userMessages: 1,
			assistantMessages: 1,
			toolCalls: 0,
			toolResults: 0,
			totalMessages: 2,
			tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
			cost: 0.1,
			contextUsage: { tokens, contextWindow: 200_000, percent },
		});
		const refreshRuntimeStats = vi
			.fn()
			.mockResolvedValueOnce(detailStats(50_000, 25))
			.mockResolvedValueOnce(detailStats(20_000, 10));
		const fakeStore = {
			...baseStore,
			sessions,
			fleet,
			hydrateSession: vi.fn(async () => {}),
			refreshRuntimeStats,
		};

		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="live" />);
		await vi.waitFor(() => expect(el.querySelector(".session-bar output.switcher")?.textContent).toContain("25%"));
		expect(el.textContent).not.toContain("ctx ?");

		setFleet((current) => ({
			...current,
			runtimes: current.runtimes.map((item) =>
				item.key === "live"
					? { ...item, state: { ...item.state, model: { provider: "test", id: "live-model" } } }
					: item,
			),
		}));
		await vi.waitFor(() => expect(el.textContent).toContain("test/live-model"));

		refreshRuntimeStats.mockClear();
		setSessions("live", "compacting", false);
		await vi.waitFor(() => expect(refreshRuntimeStats).toHaveBeenCalledOnce());
		await vi.waitFor(() => expect(el.querySelector(".session-bar output.switcher")?.textContent).toContain("10%"));

		refreshRuntimeStats.mockClear();
		refreshRuntimeStats.mockRejectedValueOnce(new Error("stats unavailable"));
		setSessions("live", "compacting", true);
		await Promise.resolve();
		setSessions("live", "compacting", false);
		await vi.waitFor(() => expect(refreshRuntimeStats).toHaveBeenCalledOnce());
		await vi.waitFor(() => expect(el.textContent).toContain("stats unavailable"));
		expect(el.querySelector(".session-bar output.switcher")?.textContent).toContain("10%");
	});

	it("session view without streaming hides stop and mode toggle", () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k2");
		const fakeStore = {
			...store,
			sessions: { k2: session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k2" />);
		expect(el.textContent).not.toContain("■ stop");
		expect(el.textContent).not.toContain("follow-up");
	});

	it("ask_user wizard: native checkboxes + free text combine into one answers[] entry", async () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask");
		session.uiRequests = [
			{
				id: "a1",
				method: "ask",
				title: "Choose validation",
				questions: [
					{
						question: "Which **checks**?\n\nUse `fast` validation.",
						options: ["unit", "browser"],
						multiSelect: true,
						allowFreeText: true,
					},
				],
			},
		];
		const fakeStore = {
			...store,
			sessions: { "k-ask": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const question = el.querySelector(".ask-question-body");
		expect(question?.querySelector("strong")?.textContent).toBe("checks");
		expect(question?.querySelector("code")?.textContent).toBe("fast");
		expect(question?.textContent).not.toContain("**");
		// ask_user renders inline in the transcript flow (scrollable), not as a
		// blocking modal overlay.
		expect(el.querySelector(".chat-inner .ask-wizard")).not.toBeNull();
		expect(el.querySelector(".modal-backdrop")).toBeNull();
		const checkboxes = el.querySelectorAll<HTMLInputElement>('.ask-option input[type="checkbox"]');
		expect(checkboxes.length).toBe(2);
		expect(el.querySelector('.ask-option input[type="radio"]')).toBeNull();

		checkboxes[0].click(); // check "unit"
		const custom = el.querySelector<HTMLInputElement>('input[id^="ask-custom-"]');
		if (!custom) throw new Error("free-text field missing");
		custom.value = "lint";
		custom.dispatchEvent(new Event("input", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 0));

		const submit = [...el.querySelectorAll("button")].find((b) => b.textContent === "submit");
		submit?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(vi.mocked(api.extensionUiResponse)).toHaveBeenCalledWith(
			"k-ask",
			expect.objectContaining({
				type: "extension_ui_response",
				id: "a1",
				answers: [expect.objectContaining({ selected: ["unit"], customText: "lint" })],
			}),
		);
	});

	it("ask_user wizard: N>=2 renders a tab strip with answered-state markers and a Submit tab", async () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask-tabs");
		session.uiRequests = [
			{
				id: "multi",
				method: "ask",
				title: "Setup",
				questions: [
					{ question: "Q one?", title: "First question", options: ["A", "B"] },
					{ question: "Q two?", title: "Second question", options: ["C", "D"] },
					{ question: "Q three?", title: "Third question", options: ["E", "F"] },
				],
			},
		];
		const fakeStore = {
			...store,
			sessions: { "k-ask-tabs": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask-tabs" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		// A tab strip with one button per question plus a trailing Submit tab.
		const tabs = el.querySelectorAll<HTMLButtonElement>(".ask-tab-strip .ask-tab");
		expect(tabs.length).toBe(4);
		expect(tabs[0].textContent).toContain("First question");
		expect(tabs[2].textContent).toContain("Third question");
		expect(tabs[3].textContent).toContain("Submit");

		// Every question starts unanswered (no answered class, no check).
		const questionTabs = [...tabs].filter((t) => !t.classList.contains("ask-tab-submit"));
		expect(questionTabs.every((t) => !t.classList.contains("answered"))).toBe(true);
		expect(el.querySelectorAll(".ask-tab-check").length).toBe(0);

		// All question panels + the review panel are mounted (so their state
		// persists) but only the active question is visible.
		const panels = el.querySelectorAll(".ask-tab-panel");
		expect(panels.length).toBe(4);
		const visible = [...panels].filter((p) => !p.classList.contains("hidden"));
		expect(visible.length).toBe(1);

		// Answering the active question marks its tab answered (class + trailing check).
		el.querySelectorAll<HTMLInputElement>('.ask-option input[type="radio"]')[0].click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		const answeredTabs = el.querySelectorAll<HTMLButtonElement>(".ask-tab-strip .ask-tab");
		expect(answeredTabs[0].classList.contains("answered")).toBe(true);
		expect(answeredTabs[0].querySelector(".ask-tab-check")).not.toBeNull();
	});

	it("ask_user wizard: clicking a tab switches the active question", async () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask-switch");
		session.uiRequests = [
			{
				id: "switch",
				method: "ask",
				title: "Setup",
				questions: [
					{ question: "First body", title: "Alpha", options: ["A", "B"] },
					{ question: "Second body", title: "Beta", options: ["C", "D"] },
				],
			},
		];
		const fakeStore = {
			...store,
			sessions: { "k-ask-switch": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask-switch" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const tabs = el.querySelectorAll<HTMLButtonElement>(".ask-tab-strip .ask-tab");
		// First question active by default.
		expect(tabs[0].getAttribute("aria-selected")).toBe("true");
		let activePanel = [...el.querySelectorAll(".ask-tab-panel")].find((p) => !p.classList.contains("hidden"));
		expect(activePanel?.textContent).toContain("First body");

		tabs[1].click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(tabs[1].getAttribute("aria-selected")).toBe("true");
		activePanel = [...el.querySelectorAll(".ask-tab-panel")].find((p) => !p.classList.contains("hidden"));
		expect(activePanel?.textContent).toContain("Second body");
	});

	it("ask_user wizard: free-text drafts persist across tabs and submit in question order", async () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask-text-tabs");
		session.uiRequests = [
			{
				id: "text-tabs",
				method: "ask",
				title: "Setup",
				questions: [
					{ question: "First details?", title: "First", allowFreeText: true },
					{ question: "Second details?", title: "Second", multiline: true },
				],
			},
		];
		const fakeStore = {
			...store,
			sessions: { "k-ask-text-tabs": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		vi.mocked(api.extensionUiResponse).mockClear();
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask-text-tabs" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const tabs = el.querySelectorAll<HTMLButtonElement>(".ask-tab-strip .ask-tab");
		const first = el.querySelector<HTMLInputElement>("#ask-custom-text-tabs-0");
		expect(first).not.toBeNull();
		first!.value = "first detail";
		first!.dispatchEvent(new Event("input", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 0));

		tabs[1].click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		const second = el.querySelector<HTMLTextAreaElement>("#ask-custom-text-tabs-1");
		expect(second).not.toBeNull();
		second!.value = "second detail";
		second!.dispatchEvent(new Event("input", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 0));

		tabs[0].click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(first!.value).toBe("first detail");
		tabs[1].click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(second!.value).toBe("second detail");

		tabs[2].click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		const submitAll = [...el.querySelectorAll("button")].find((button) => button.textContent === "Submit all");
		submitAll?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(vi.mocked(api.extensionUiResponse)).toHaveBeenCalledWith(
			"k-ask-text-tabs",
			expect.objectContaining({
				type: "extension_ui_response",
				id: "text-tabs",
				answers: [
					expect.objectContaining({ selected: [], customText: "first detail" }),
					expect.objectContaining({ selected: [], customText: "second detail" }),
				],
			}),
		);
	});

	it("ask_user wizard: ArrowRight/ArrowLeft/Tab navigate tabs with wrap-around", async () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask-kbnav");
		session.uiRequests = [
			{
				id: "kbnav",
				method: "ask",
				title: "Setup",
				questions: [
					{ question: "First body", title: "Alpha", options: ["A", "B"] },
					{ question: "Second body", title: "Beta", options: ["C", "D"] },
				],
			},
		];
		const fakeStore = {
			...store,
			sessions: { "k-ask-kbnav": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask-kbnav" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		// Tabs: [question 0, question 1, Submit/review] → indices 0,1,2.
		const activeIndex = () =>
			[...el.querySelectorAll<HTMLButtonElement>(".ask-tab-strip .ask-tab")].findIndex(
				(t) => t.getAttribute("aria-selected") === "true",
			);
		const key = async (k: string) => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: k }));
			await new Promise((resolve) => setTimeout(resolve, 0));
		};

		expect(activeIndex()).toBe(0);
		await key("ArrowRight");
		expect(activeIndex()).toBe(1);
		await key("ArrowRight");
		expect(activeIndex()).toBe(2); // Submit/review tab
		await key("ArrowRight");
		expect(activeIndex()).toBe(0); // wraps forward past the review tab
		await key("ArrowLeft");
		expect(activeIndex()).toBe(2); // wraps backward to the review tab
		await key("Tab");
		expect(activeIndex()).toBe(0); // Tab advances and wraps
	});

	it("ask_user wizard: digit/Enter typed into a text field do not toggle options or submit", async () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask-defer");
		session.uiRequests = [
			{
				id: "defer",
				method: "ask",
				title: "Setup",
				questions: [{ question: "Pick one", title: "Solo", options: ["A", "B"], multiline: true }],
			},
		];
		const fakeStore = {
			...store,
			sessions: { "k-ask-defer": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		vi.mocked(api.extensionUiResponse).mockClear();
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask-defer" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const textarea = el.querySelector<HTMLTextAreaElement>(".ask-custom-field textarea");
		expect(textarea).not.toBeNull();

		// A digit typed into the free-text field must NOT toggle option 2.
		textarea?.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 0));
		const options = el.querySelectorAll<HTMLInputElement>(".ask-option input");
		expect([...options].some((o) => o.checked)).toBe(false);

		// Enter inside the textarea must NOT submit the single-question wizard.
		textarea?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(vi.mocked(api.extensionUiResponse)).not.toHaveBeenCalled();
	});

	it("ask_user wizard: single-question Enter submits only from its own field, not Stop or outside inputs", async () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask-enter-scope");
		session.uiRequests = [
			{
				id: "enter-scope",
				method: "ask",
				title: "Solo",
				questions: [{ question: "Only one?", options: ["A", "B"], allowFreeText: true }],
			},
		];
		const fakeStore = {
			...store,
			sessions: { "k-ask-enter-scope": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		vi.mocked(api.extensionUiResponse).mockClear();
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask-enter-scope" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const fire = async (target: EventTarget, key: string) => {
			target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
			await new Promise((resolve) => setTimeout(resolve, 0));
		};

		// Enter on the wizard's own Stop button must NOT submit a skipped answer —
		// the button keeps its native Enter-to-click (abort) behavior instead.
		const stop = [...el.querySelectorAll("button")].find((b) => b.textContent === "■ stop agent");
		expect(stop).toBeTruthy();
		await fire(stop!, "Enter");
		expect(vi.mocked(api.extensionUiResponse)).not.toHaveBeenCalled();

		// Enter on an unrelated single-line input elsewhere on the page (e.g. the
		// model filter or rename field) must be left completely alone.
		const outside = document.createElement("input");
		outside.type = "text";
		document.body.appendChild(outside);
		await fire(outside, "Enter");
		expect(vi.mocked(api.extensionUiResponse)).not.toHaveBeenCalled();
		outside.remove();

		// Enter from the wizard's OWN single-line answer field does submit.
		const field = el.querySelector<HTMLInputElement>('input[id^="ask-custom-"]');
		expect(field).toBeTruthy();
		field!.value = "typed answer";
		field!.dispatchEvent(new Event("input", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 0));
		await fire(field!, "Enter");
		expect(vi.mocked(api.extensionUiResponse)).toHaveBeenCalledTimes(1);
		expect(vi.mocked(api.extensionUiResponse)).toHaveBeenCalledWith(
			"k-ask-enter-scope",
			expect.objectContaining({
				type: "extension_ui_response",
				id: "enter-scope",
				answers: [expect.objectContaining({ customText: "typed answer" })],
			}),
		);
	});

	it("ask_user wizard: arrow/Tab in a focused field do not switch tabs (N>=2)", async () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask-kbnav-field");
		session.uiRequests = [
			{
				id: "kbnav-field",
				method: "ask",
				title: "Setup",
				questions: [
					{ question: "First body", title: "Alpha", options: ["A", "B"], allowFreeText: true },
					{ question: "Second body", title: "Beta", multiline: true },
				],
			},
		];
		const fakeStore = {
			...store,
			sessions: { "k-ask-kbnav-field": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask-kbnav-field" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const activeIndex = () =>
			[...el.querySelectorAll<HTMLButtonElement>(".ask-tab-strip .ask-tab")].findIndex(
				(t) => t.getAttribute("aria-selected") === "true",
			);
		const fireFrom = async (target: EventTarget, k: string) => {
			target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
			await new Promise((resolve) => setTimeout(resolve, 0));
		};

		// Start on the first question tab.
		expect(activeIndex()).toBe(0);

		// A focused single-line input on question 0: arrows move the caret and Tab
		// does its normal thing — none may switch the active wizard tab.
		const input = el.querySelector<HTMLInputElement>('input[id^="ask-custom-"]');
		expect(input).toBeTruthy();
		await fireFrom(input!, "ArrowLeft");
		expect(activeIndex()).toBe(0);
		await fireFrom(input!, "ArrowRight");
		expect(activeIndex()).toBe(0);
		await fireFrom(input!, "Tab");
		expect(activeIndex()).toBe(0);

		// Switch to question 1 (a multiline textarea) and repeat from the textarea.
		const tabs = el.querySelectorAll<HTMLButtonElement>(".ask-tab-strip .ask-tab");
		tabs[1].click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(activeIndex()).toBe(1);

		const textarea = el.querySelector<HTMLTextAreaElement>(".ask-custom-field textarea");
		expect(textarea).toBeTruthy();
		await fireFrom(textarea!, "ArrowLeft");
		expect(activeIndex()).toBe(1);
		await fireFrom(textarea!, "ArrowRight");
		expect(activeIndex()).toBe(1);
		await fireFrom(textarea!, "Tab");
		expect(activeIndex()).toBe(1);
	});

	it("ask_user wizard: digit keys toggle options and Submit all sends one answer per question", async () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask-digits");
		session.uiRequests = [
			{
				id: "digits",
				method: "ask",
				title: "Setup",
				questions: [
					{ question: "First?", title: "One", options: ["A", "B"] },
					{ question: "Second?", title: "Two", options: ["C", "D"] },
				],
			},
		];
		const fakeStore = {
			...store,
			sessions: { "k-ask-digits": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		vi.mocked(api.extensionUiResponse).mockClear();
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask-digits" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		// Digit "2" selects the second option of the active (first) question.
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "2" }));
		await new Promise((resolve) => setTimeout(resolve, 0));

		// Switch to the second question and pick its first option.
		const tabs = el.querySelectorAll<HTMLButtonElement>(".ask-tab-strip .ask-tab");
		tabs[1].click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "1" }));
		await new Promise((resolve) => setTimeout(resolve, 0));

		// Move to the review tab and submit everything.
		tabs[2].click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		const submitAll = [...el.querySelectorAll("button")].find((b) => b.textContent === "Submit all");
		submitAll?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(vi.mocked(api.extensionUiResponse)).toHaveBeenCalledWith(
			"k-ask-digits",
			expect.objectContaining({
				type: "extension_ui_response",
				id: "digits",
				answers: [expect.objectContaining({ selected: ["B"] }), expect.objectContaining({ selected: ["C"] })],
			}),
		);
	});

	it("ask_user wizard: review panel summarizes answers and marks unanswered questions", async () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask-review");
		session.uiRequests = [
			{
				id: "review",
				method: "ask",
				title: "Setup",
				questions: [
					{ question: "First?", title: "One", options: ["A", "B"] },
					{ question: "Second?", title: "Two", options: ["C", "D"] },
				],
			},
		];
		const fakeStore = {
			...store,
			sessions: { "k-ask-review": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		vi.mocked(api.extensionUiResponse).mockClear();
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask-review" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		// Answer only the first question, then open the review tab.
		el.querySelectorAll<HTMLInputElement>('.ask-option input[type="radio"]')[0].click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		const tabs = el.querySelectorAll<HTMLButtonElement>(".ask-tab-strip .ask-tab");
		tabs[2].click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		const items = el.querySelectorAll(".ask-review-item");
		expect(items.length).toBe(2);
		expect(items[0].querySelector(".ask-review-answer")?.textContent).toContain("A");
		expect(items[1].querySelector(".ask-review-answer.muted")?.textContent).toContain("(unanswered)");

		// Submitting marks the unanswered second question as skipped.
		const submitAll = [...el.querySelectorAll("button")].find((b) => b.textContent === "Submit all");
		submitAll?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(vi.mocked(api.extensionUiResponse)).toHaveBeenCalledWith(
			"k-ask-review",
			expect.objectContaining({
				id: "review",
				answers: [
					expect.objectContaining({ selected: ["A"] }),
					expect.objectContaining({ selected: [], skipped: true }),
				],
			}),
		);
	});

	it("ask_user wizard: a single-question request shows no tab strip", async () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask-one");
		session.uiRequests = [
			{ id: "o1", method: "ask", title: "Solo", questions: [{ question: "Only one?", options: ["A", "B"] }] },
		];
		const fakeStore = {
			...store,
			sessions: { "k-ask-one": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask-one" />);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(el.querySelector(".ask-tab-strip")).toBeNull();
		expect(el.querySelector(".ask-wizard")).not.toBeNull();
		expect(el.querySelector(".ask-question")).not.toBeNull();
	});

	it("ask_user dialog: single-select keeps stop-agent accessible in the mobile question card", async () => {
		stubMobile(true);
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask2");
		session.uiRequests = [
			{ id: "a2", method: "ask", title: "Pick", questions: [{ question: "Which one?", options: ["A", "B"] }] },
		];
		const fakeStore = {
			...store,
			sessions: { "k-ask2": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		vi.mocked(api.abort).mockClear();
		vi.mocked(api.extensionUiResponse).mockClear();
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask2" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const radios = el.querySelectorAll<HTMLInputElement>('.ask-option input[type="radio"]');
		expect(radios.length).toBe(2);

		const stop = [...el.querySelectorAll("button")].find((button) => button.textContent === "■ stop agent");
		stop?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(vi.mocked(api.abort)).toHaveBeenCalledWith("k-ask2");
		expect(vi.mocked(api.extensionUiResponse)).not.toHaveBeenCalled();
	});

	it("keeps the stop-agent action available when aborting fails", async () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask-stop-retry");
		session.uiRequests = [
			{
				id: "a-stop-retry",
				method: "ask",
				title: "Retry",
				questions: [{ question: "Still there?", options: ["A", "B"] }],
			},
		];
		const fakeStore = {
			...store,
			sessions: { "k-ask-stop-retry": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		vi.mocked(api.abort).mockClear();
		vi.mocked(api.abort).mockRejectedValueOnce(new Error("offline"));
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask-stop-retry" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const stop = [...el.querySelectorAll("button")].find((button) => button.textContent === "■ stop agent");
		stop?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(el.querySelector(".ask-wizard")).not.toBeNull();
		expect(el.textContent).toContain("offline");
		expect(stop?.disabled).toBe(false);

		vi.mocked(api.abort).mockResolvedValueOnce({});
		stop?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(vi.mocked(api.abort)).toHaveBeenCalledTimes(2);
	});

	it("retains a selected + typed answer across a failed send and resends it on retry", async () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask-state");
		session.uiRequests = [
			{
				id: "a-state",
				method: "ask",
				title: "Pick",
				questions: [{ question: "Which?", options: ["A", "B"], allowFreeText: true }],
			},
		];
		const resolveUiRequest = vi.fn();
		const fakeStore = {
			...store,
			sessions: { "k-ask-state": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
			resolveUiRequest,
		};
		vi.mocked(api.extensionUiResponse).mockClear();
		vi.mocked(api.extensionUiResponse).mockRejectedValueOnce(new Error("offline"));
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask-state" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		// Choose an option and type free text, then fail the send.
		const radio = el.querySelector<HTMLInputElement>('.ask-option input[type="radio"]');
		if (!radio) throw new Error("radio missing");
		radio.click();
		const custom = el.querySelector<HTMLInputElement>('input[id^="ask-custom-"]');
		if (!custom) throw new Error("free-text field missing");
		custom.value = "extra";
		custom.dispatchEvent(new Event("input", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 0));

		const submitButton = () => [...el.querySelectorAll("button")].find((b) => b.textContent === "submit");
		submitButton()?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		// Failure keeps the question and preserves the entered answer state.
		expect(resolveUiRequest).not.toHaveBeenCalled();
		expect(el.querySelector(".ask-wizard")).not.toBeNull();
		expect(el.querySelector<HTMLInputElement>('.ask-option input[type="radio"]')?.checked).toBe(true);
		expect(el.querySelector<HTMLInputElement>('input[id^="ask-custom-"]')?.value).toBe("extra");

		// Retry succeeds and sends the same retained answer, not a stateless skip.
		vi.mocked(api.extensionUiResponse).mockResolvedValueOnce({ ok: true });
		submitButton()?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(vi.mocked(api.extensionUiResponse)).toHaveBeenLastCalledWith(
			"k-ask-state",
			expect.objectContaining({
				id: "a-state",
				answers: [expect.objectContaining({ selected: ["A"], customText: "extra" })],
			}),
		);
		expect(resolveUiRequest).toHaveBeenCalledWith("k-ask-state", "a-state");
	});

	it("suppresses duplicate sends while a response POST is still in flight", async () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask-dedup");
		session.uiRequests = [
			{ id: "a-dedup", method: "ask", title: "Pick", questions: [{ question: "Which?", options: ["A", "B"] }] },
		];
		const fakeStore = {
			...store,
			sessions: { "k-ask-dedup": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		vi.mocked(api.extensionUiResponse).mockClear();
		let release!: () => void;
		vi.mocked(api.extensionUiResponse).mockReturnValueOnce(
			new Promise((resolve) => {
				release = () => resolve({ ok: true });
			}),
		);
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask-dedup" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const radio = el.querySelector<HTMLInputElement>('.ask-option input[type="radio"]');
		if (!radio) throw new Error("radio missing");
		radio.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		const submitButton = () => [...el.querySelectorAll("button")].find((b) => b.textContent === "submit");
		// Three rapid clicks while the first POST is still pending.
		submitButton()?.click();
		submitButton()?.click();
		submitButton()?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(vi.mocked(api.extensionUiResponse)).toHaveBeenCalledTimes(1);
		release();
		await new Promise((resolve) => setTimeout(resolve, 0));
	});

	it("stops the agent when Escape is pressed and shows a timeout countdown", async () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask-esc");
		session.uiRequests = [
			{
				id: "a-esc",
				method: "ask",
				title: "Pick",
				questions: [{ question: "Which?", options: ["A", "B"] }],
				timeout: 30_000,
			},
		];
		const fakeStore = {
			...store,
			sessions: { "k-ask-esc": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		vi.mocked(api.abort).mockClear();
		vi.mocked(api.extensionUiResponse).mockClear();
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask-esc" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		// A visible auto-stop countdown mirrors the TUI.
		expect(el.textContent).toContain("auto-stops in");

		// Escape stops the whole turn, matching the explicit card action.
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(vi.mocked(api.abort)).toHaveBeenCalledWith("k-ask-esc");
		expect(vi.mocked(api.extensionUiResponse)).not.toHaveBeenCalled();
	});

	it("auto-stops an ask request exactly once when the client-side countdown reaches zero", async () => {
		vi.useFakeTimers();
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask-timeout");
		session.uiRequests = [
			{
				id: "a-timeout",
				method: "ask",
				title: "Pick",
				questions: [{ question: "Which?", options: ["A", "B"] }],
				timeout: 30_000,
			},
		];
		const fakeStore = {
			...store,
			sessions: { "k-ask-timeout": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		vi.mocked(api.abort).mockClear();
		vi.mocked(api.extensionUiResponse).mockClear();
		mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask-timeout" />);
		await vi.advanceTimersByTimeAsync(0);

		// Not yet fired one tick before the deadline.
		await vi.advanceTimersByTimeAsync(29_000);
		expect(vi.mocked(api.abort)).not.toHaveBeenCalled();

		// The countdown backstop stops the whole turn exactly once at zero.
		await vi.advanceTimersByTimeAsync(1_000);
		expect(vi.mocked(api.abort)).toHaveBeenCalledTimes(1);
		expect(vi.mocked(api.abort)).toHaveBeenCalledWith("k-ask-timeout");
		expect(vi.mocked(api.extensionUiResponse)).not.toHaveBeenCalled();

		// clearInterval on fire prevents any repeated stop request.
		await vi.advanceTimersByTimeAsync(60_000);
		expect(vi.mocked(api.abort)).toHaveBeenCalledTimes(1);
	});

	it("uses the authoritative remaining deadline after a timed ask is recovered", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-30T18:00:00Z"));
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask-recovered-timeout");
		session.uiRequests = [
			{
				id: "a-recovered-timeout",
				method: "ask",
				title: "Pick",
				questions: [{ question: "Which?", options: ["A", "B"] }],
				timeout: 30_000,
				// Twenty-five seconds elapsed before reload; only five remain.
				expiresAt: Date.now() + 5_000,
			},
		];
		const fakeStore = {
			...store,
			sessions: { "k-ask-recovered-timeout": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		vi.mocked(api.abort).mockClear();
		vi.mocked(api.extensionUiResponse).mockClear();
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask-recovered-timeout" />);
		await vi.advanceTimersByTimeAsync(0);

		expect(el.textContent).toContain("auto-stops in 5s");
		await vi.advanceTimersByTimeAsync(4_000);
		expect(vi.mocked(api.abort)).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(vi.mocked(api.abort)).toHaveBeenCalledTimes(1);
		expect(vi.mocked(api.abort)).toHaveBeenCalledWith("k-ask-recovered-timeout");
		expect(vi.mocked(api.extensionUiResponse)).not.toHaveBeenCalled();
	});

	it("ask_user tool card stays collapsed while running (unlike other running tools)", async () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-ask-collapse");
		session.entries = [
			{
				kind: "tool",
				toolCallId: "ask-tc",
				toolName: "ask_user",
				args: { title: "Favorite Composer", options: ["Bach", "Mozart"] },
				status: "running",
				resultText: "",
				startedAt: Date.now(),
			},
			{
				kind: "tool",
				toolCallId: "bash-tc",
				toolName: "bash",
				args: { command: "pwd" },
				status: "running",
				resultText: "",
				startedAt: Date.now(),
			},
		] as any;
		const fakeStore = {
			...store,
			sessions: { "k-ask-collapse": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-ask-collapse" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const cards = [...el.querySelectorAll<HTMLDetailsElement>("details.tool")];
		const askCard = cards.find((c) => c.querySelector(".tool-name")?.textContent === "ask_user");
		const bashCard = cards.find((c) => c.querySelector(".tool-name")?.textContent === "bash");
		if (!askCard || !bashCard) throw new Error("expected both tool cards to render");
		// The still-running ask_user card is collapsed; a normal running tool (bash) auto-opens.
		expect(askCard.open).toBe(false);
		expect(bashCard.open).toBe(true);
	});

	it("session header prefers live session_name_changed state", () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-live");
		session.sessionName = "live rename";
		const fakeStore = {
			...store,
			sessions: { "k-live": session },
			fleet: () => ({
				runtimes: [
					{
						key: "k-live",
						cwd: "/repo",
						state: {
							sessionId: "s1",
							sessionName: "stale name",
							thinkingLevel: "off",
							isStreaming: false,
							isCompacting: false,
							steeringMode: "all",
							followUpMode: "all",
							autoCompactionEnabled: true,
							messageCount: 0,
							pendingMessageCount: 0,
						},
						backgroundAgents: [],
						needsAttention: false,
						createdAt: new Date().toISOString(),
						lastActivity: new Date().toISOString(),
					},
				],
				diskSessions: [],
			}),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-live" />);
		expect(el.querySelector(".session-bar .title")?.textContent).toBe("live rename");
	});

	it("session top and bottom chrome collapse with visible reopen hints", () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-collapse");
		const fakeStore = {
			...store,
			sessions: { "k-collapse": session },
			fleet: () => ({
				runtimes: [
					{
						key: "k-collapse",
						cwd: "/repo",
						state: {
							sessionId: "s1",
							thinkingLevel: "off",
							isStreaming: false,
							isCompacting: false,
							steeringMode: "all",
							followUpMode: "all",
							autoCompactionEnabled: true,
							messageCount: 0,
							pendingMessageCount: 0,
							model: { provider: "test", id: "long-model" },
						},
						backgroundAgents: [],
						needsAttention: false,
						createdAt: new Date().toISOString(),
						lastActivity: new Date().toISOString(),
					},
				],
				diskSessions: [],
			}),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-collapse" />);
		expect(el.querySelector("textarea")).not.toBeNull();
		expect(el.querySelector(".model-switcher")).not.toBeNull();

		[...el.querySelectorAll("button")].find((button) => button.textContent?.includes("details ▴"))?.click();
		expect(el.querySelector(".model-switcher")).toBeNull();
		expect(el.textContent).toContain("details ▾");

		[...el.querySelectorAll("button")].find((button) => button.textContent?.includes("compose ▾"))?.click();
		expect(el.querySelector("textarea")).toBeNull();
		expect(el.textContent).toContain("composer hidden for transcript reading");
		expect(el.textContent).toContain("compose ▴");
	});

	it("keeps dock panels together and the composer outside their scroll wrapper", () => {
		const store = makeStore() as any;
		const session = populatedSession("k-dock-layout");
		const fakeStore = {
			...store,
			sessions: { "k-dock-layout": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-dock-layout" />);
		const dockInner = el.querySelector(".dock-inner");
		const dockPanels = dockInner?.querySelector(".dock-panels");
		const composer = dockInner?.querySelector(".composer");

		expect(dockPanels?.parentElement).toBe(dockInner);
		expect(dockPanels?.querySelector("details.tasks:not(.subagents)")).not.toBeNull();
		expect(dockPanels?.querySelector("details.subagents")).not.toBeNull();
		expect(dockPanels?.querySelector(".status-line")).not.toBeNull();
		expect(composer?.parentElement).toBe(dockInner);
		expect(dockPanels?.contains(composer ?? null)).toBe(false);
	});

	it("in-session subagent panel collapses with the task-tracker details pattern", () => {
		const store = makeStore() as any;
		const session = populatedSession("k-subpanel");
		const fakeStore = {
			...store,
			sessions: { "k-subpanel": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-subpanel" />);
		const panel = el.querySelector("details.subagents") as HTMLDetailsElement;
		expect(panel).not.toBeNull();
		expect(panel.open).toBe(true);
		expect(panel.querySelector("summary")?.textContent).toContain("subagents — 1 running · 0 done");
		expect(el.textContent).toContain("scan things");

		setDetailsOpen(panel, false);
		expect(panel.open).toBe(false);
		// The count stays visible in the summary while collapsed
		expect(panel.querySelector("summary")?.textContent).toContain("subagents — 1 running · 0 done");
	});

	it("starts the subagent panel collapsed on mobile while keeping the count visible", () => {
		stubMobile(true);
		const store = makeStore() as any;
		const session = populatedSession("k-subpanel-mobile");
		const fakeStore = {
			...store,
			sessions: { "k-subpanel-mobile": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-subpanel-mobile" />);
		const panel = el.querySelector("details.subagents") as HTMLDetailsElement;
		expect(panel).not.toBeNull();
		expect(panel.open).toBe(false);
		expect(panel.querySelector("summary")?.textContent).toContain("subagents — 1 running · 0 done");
	});

	it("lists every subagent beyond the old four-agent cap, newest spawn first, with drill-in navigation", () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-submany");
		applySessionEvent(session, { type: "agent_start" });
		for (let i = 1; i <= 6; i++) {
			applySessionEvent(session, {
				type: "background_agent_start",
				agentId: `bg${i}`,
				agentType: "Explore",
				taskSummary: `task ${i}`,
				sessionDir: "/dir",
			});
		}
		for (let i = 2; i <= 6; i++) {
			applySessionEvent(session, {
				type: "background_agent_end",
				agentId: `bg${i}`,
				agentType: "Explore",
				success: true,
			});
		}
		// Pin distinct spawn times so the newest-first ordering is deterministic
		for (let i = 1; i <= 6; i++) {
			session.backgroundAgents[`bg${i}`]!.startedAt = new Date(1_000_000 + i * 1000).toISOString();
		}
		const navigate = vi.fn();
		const fakeStore = {
			...store,
			sessions: { "k-submany": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
			navigate,
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-submany" />);
		const chips = el.querySelectorAll(".subagent-list .agent-chip");
		expect(chips).toHaveLength(6);
		expect(el.textContent).toContain("subagents — 1 running · 5 done");

		// Newest spawned at the top, oldest at the bottom
		expect(chips[0]?.textContent).toContain("task 6");
		expect(chips[5]?.textContent).toContain("task 1");

		(chips[0] as HTMLButtonElement).click();
		expect(navigate).toHaveBeenCalledWith({ screen: "subagent", key: "k-submany", agentId: "bg6" });
	});

	/** A session whose `bg-live` child is running (and not streaming) plus a fake store around it. */
	function liveSubagentStore(key: string) {
		const store = makeStore() as any;
		const session = populatedSession(key);
		applySessionEvent(session, {
			type: "background_agent_start",
			agentId: "bg-live",
			agentType: "Explore",
			taskSummary: "scan things",
		});
		return {
			session,
			fakeStore: { ...store, sessions: { [key]: session }, fleet: () => ({ runtimes: [], diskSessions: [] }) },
		};
	}

	function subagentStopButton(el: HTMLElement): HTMLButtonElement | undefined {
		return [...el.querySelectorAll(".dock .status-line button")].find((button) =>
			/■ stop|stopping…/.test(button.textContent ?? ""),
		) as HTMLButtonElement | undefined;
	}

	it("subagent drill-in shows ■ stop for a running child even when it is not streaming", async () => {
		const { session, fakeStore } = liveSubagentStore("k-stop-visible");
		expect(session.subagents["bg-live"]?.streaming).toBeFalsy();
		const el = mount(() => <SubagentScreen store={fakeStore} sessionKey="k-stop-visible" agentId="bg-live" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const stop = subagentStopButton(el);
		expect(stop).toBeDefined();
		expect(stop?.textContent).toBe("■ stop");
		// Same style as the session view's controls-dock stop.
		expect(stop?.className).toContain("btn-small");
		expect(stop?.className).toContain("btn-danger");
		expect(el.textContent).not.toContain("● working");
	});

	it("subagent drill-in shows ■ stop alongside ● working while the child is streaming", async () => {
		const { session, fakeStore } = liveSubagentStore("k-stop-streaming");
		applySessionEvent(session, {
			type: "background_agent_event",
			agentId: "bg-live",
			event: { type: "agent_start" },
		});
		expect(session.subagents["bg-live"]?.streaming).toBe(true);
		vi.mocked(api.abortSubagent).mockClear();
		const el = mount(() => <SubagentScreen store={fakeStore} sessionKey="k-stop-streaming" agentId="bg-live" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(el.querySelector(".dock .status-line .working")?.textContent).toBe("● working");
		const stop = subagentStopButton(el);
		expect(stop?.textContent).toBe("■ stop");
		expect(stop?.disabled).toBe(false);
		stop!.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(api.abortSubagent).toHaveBeenCalledWith("k-stop-streaming", "bg-live");
	});

	it("subagent ■ stop stops only that child and locks steering while the stop is in flight", async () => {
		const { fakeStore } = liveSubagentStore("k-stop-one");
		vi.mocked(api.abortSubagent).mockClear();
		vi.mocked(api.abort).mockClear();
		const el = mount(() => <SubagentScreen store={fakeStore} sessionKey="k-stop-one" agentId="bg-live" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		subagentStopButton(el)!.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(api.abortSubagent).toHaveBeenCalledTimes(1);
		expect(api.abortSubagent).toHaveBeenCalledWith("k-stop-one", "bg-live");
		expect(api.abort).not.toHaveBeenCalled();
		const stop = subagentStopButton(el)!;
		expect(stop.textContent).toBe("stopping…");
		expect(stop.disabled).toBe(true);
		expect((el.querySelector("textarea") as HTMLTextAreaElement).disabled).toBe(true);
		expect((el.querySelector("button.send") as HTMLButtonElement).disabled).toBe(true);

		// A second click while stopping does not issue another request.
		stop.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(api.abortSubagent).toHaveBeenCalledTimes(1);
	});

	it("subagent stop failures stay visible and the button re-enables for a retry", async () => {
		const { fakeStore } = liveSubagentStore("k-stop-fail");
		vi.mocked(api.abortSubagent).mockClear();
		vi.mocked(api.abortSubagent).mockRejectedValueOnce(new Error("runtime unreachable"));
		const el = mount(() => <SubagentScreen store={fakeStore} sessionKey="k-stop-fail" agentId="bg-live" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		subagentStopButton(el)!.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(el.querySelector(".pair-error")?.textContent).toContain("runtime unreachable");
		const stop = subagentStopButton(el)!;
		expect(stop.textContent).toBe("■ stop");
		expect(stop.disabled).toBe(false);
		expect((el.querySelector("textarea") as HTMLTextAreaElement).disabled).toBe(false);

		stop.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(api.abortSubagent).toHaveBeenCalledTimes(2);
		expect(el.querySelector(".pair-error")).toBeNull();
	});

	it("subagent ■ stop is hidden for completed, failed, cancelled, and closed children", () => {
		const cases: Array<{ key: string; end?: Record<string, unknown>; closed?: boolean; note: string }> = [
			{ key: "k-done", end: { success: true, cancelled: false }, note: "no longer running" },
			{ key: "k-failed", end: { success: false, cancelled: false }, note: "no longer running" },
			{ key: "k-cancelled", end: { success: false, cancelled: true }, note: "This subagent was stopped" },
			{ key: "k-closed", closed: true, note: "This session is closed" },
		];
		for (const testCase of cases) {
			const { session, fakeStore } = liveSubagentStore(testCase.key);
			if (testCase.end) {
				applySessionEvent(session, {
					type: "background_agent_end",
					agentId: "bg-live",
					agentType: "Explore",
					...testCase.end,
				});
			}
			if (testCase.closed) session.closed = { cwd: "/repo", sessionFile: "/sessions/closed.jsonl" };
			const el = mount(() => <SubagentScreen store={fakeStore} sessionKey={testCase.key} agentId="bg-live" />);
			expect(subagentStopButton(el), testCase.key).toBeUndefined();
			expect(el.textContent, testCase.key).toContain(testCase.note);
		}
	});

	it("a cancelled subagent shows a cancelled status chip, not an error", () => {
		const { session, fakeStore } = liveSubagentStore("k-cancel-chip");
		applySessionEvent(session, {
			type: "background_agent_end",
			agentId: "bg-live",
			agentType: "Explore",
			success: false,
			cancelled: true,
		});
		const el = mount(() => <SubagentScreen store={fakeStore} sessionKey="k-cancel-chip" agentId="bg-live" />);
		const chip = el.querySelector(".session-header-actions .chip");
		expect(chip?.textContent).toContain("cancelled");
		expect(chip?.className).toContain("chip-idle");
		expect(chip?.className).not.toContain("chip-error");
	});

	it("the session subagent panel marks cancelled agents distinctly from failed ones", () => {
		const store = makeStore() as any;
		const session = createSessionViewState("k-panel-cancel");
		for (const agentId of ["bg-failed", "bg-cancelled"]) {
			applySessionEvent(session, {
				type: "background_agent_start",
				agentId,
				agentType: "Explore",
				taskSummary: agentId,
			});
		}
		applySessionEvent(session, {
			type: "background_agent_end",
			agentId: "bg-failed",
			success: false,
			cancelled: false,
		});
		applySessionEvent(session, {
			type: "background_agent_end",
			agentId: "bg-cancelled",
			success: false,
			cancelled: true,
		});
		const fakeStore = {
			...store,
			sessions: { "k-panel-cancel": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k-panel-cancel" />);
		const chips = [...el.querySelectorAll(".subagent-list .agent-chip")];
		const glyphFor = (agentId: string) =>
			chips.find((chip) => chip.textContent?.includes(agentId))?.querySelector("span")?.textContent;
		expect(glyphFor("bg-failed")).toBe("✕");
		expect(glyphFor("bg-cancelled")).toBe("■");
		expect(el.textContent).toContain("subagents — 0 running · 2 done");
	});

	it("subagent drill-in renders completed transcripts read-only", () => {
		const store = makeStore() as any;
		const session = populatedSession("k1");
		applySessionEvent(session, {
			type: "subagent_arbitration",
			agentId: "bg1",
			status: "success",
			proposed: { agent: "Explore", model: "provider/frontier", thinking: "high" },
			final: { agent: "feature-dev", model: "provider/cheap", thinking: "low" },
			changed: ["agent", "model", "thinking"],
		});
		applySessionEvent(session, {
			type: "background_agent_event",
			agentId: "bg1",
			event: {
				type: "message_end",
				message: { role: "assistant", model: "haiku", content: [{ type: "text", text: "subagent says hi" }] },
			},
		});
		applySessionEvent(session, {
			type: "background_agent_end",
			agentId: "bg1",
			agentType: "feature-dev",
			success: true,
		});
		const fakeStore = {
			...store,
			sessions: { k1: session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
		};
		const el = mount(() => <SubagentScreen store={fakeStore} sessionKey="k1" agentId="bg1" />);
		expect(el.textContent).toContain("subagent says hi");
		expect(el.textContent).toContain("agent, model, thinking changed");
		expect(el.textContent).toContain("feature-dev · provider/cheap · low");
		expect(el.textContent).toContain("no longer running");
		expect(el.querySelector("textarea")).toBeNull();
	});

	it("closed subagents retain their transcript and all steering controls become read-only", () => {
		const store = makeStore() as any;
		const session = populatedSession("closed-subagent");
		applySessionEvent(session, {
			type: "background_agent_event",
			agentId: "bg1",
			event: {
				type: "message_end",
				message: {
					role: "assistant",
					model: "test",
					content: [{ type: "text", text: "closed child transcript remains" }],
				},
			},
		});
		session.closed = { cwd: "/repo", sessionFile: "/sessions/closed.jsonl" };
		const fakeStore = {
			...store,
			sessions: { "closed-subagent": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
		};

		const el = mount(() => <SubagentScreen store={fakeStore} sessionKey="closed-subagent" agentId="bg1" />);

		expect(el.textContent).toContain("closed child transcript remains");
		expect(el.textContent).toContain("subagent transcript is read-only");
		expect(el.querySelector('[data-banner-key="closed"]')?.textContent).toContain("Resume session");
		expect(el.querySelector('[data-banner-key="closed"]')?.textContent).toContain("Choose directory");
		expect(el.querySelector('[data-banner-key="closed"]')?.textContent).toContain("Return to fleet");
		expect(el.querySelector("textarea")).toBeNull();
		expect(el.querySelector(".composer")).toBeNull();
		expect(el.querySelector("button.send")).toBeNull();
	});

	it("closed subagent chooser submits the selected cwd and retains failures for retry", async () => {
		const store = makeStore() as any;
		const session = populatedSession("closed-subagent-chooser");
		session.closed = { cwd: "/missing/project", sessionFile: "/sessions/closed-subagent.jsonl" };
		let attempt = 0;
		const resumeClosedSession = vi.fn(async () => {
			attempt++;
			session.closed!.resumeError = attempt === 1 ? "replacement rejected" : undefined;
		});
		const fakeStore = {
			...store,
			sessions: { "closed-subagent-chooser": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			resumeClosedSession,
		};
		const el = mount(() => <SubagentScreen store={fakeStore} sessionKey="closed-subagent-chooser" agentId="bg1" />);

		const choose = [...el.querySelectorAll('[data-banner-key="closed"] button')].find((button) =>
			button.textContent?.includes("Choose directory"),
		) as HTMLButtonElement;
		choose.click();
		const input = el.querySelector("#resume-runtime-cwd") as HTMLInputElement;
		input.value = "/replacement/project";
		input.dispatchEvent(new InputEvent("input", { bubbles: true }));
		const submit = [...el.querySelectorAll(".modal-actions button")].find(
			(button) => button.textContent === "resume session",
		) as HTMLButtonElement;

		submit.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(resumeClosedSession).toHaveBeenLastCalledWith("closed-subagent-chooser", "/replacement/project");
		expect(el.querySelector(".resume-session-modal")).not.toBeNull();
		expect(el.querySelector('[role="alert"]')?.textContent).toContain("replacement rejected");

		submit.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(resumeClosedSession).toHaveBeenCalledTimes(2);
		expect(el.querySelector(".resume-session-modal")).toBeNull();
	});

	it("subagent drill-in sends unchanged steering text and shows the child queue mode", async () => {
		const store = makeStore() as any;
		const session = populatedSession("k-live-steer");
		applySessionEvent(session, {
			type: "background_agent_start",
			agentId: "bg-live",
			agentType: "Explore",
			taskSummary: "scan things",
		});
		const fakeStore = {
			...store,
			sessions: { "k-live-steer": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
		};
		vi.mocked(api.subagentPending).mockResolvedValue({
			steeringMode: "one-at-a-time",
			pending: { steering: ["first"], followUp: [] },
		});
		const el = mount(() => <SubagentScreen store={fakeStore} sessionKey="k-live-steer" agentId="bg-live" />);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
		expect(textarea).not.toBeNull();
		expect(el.textContent).toContain("steering delivery: one-at-a-time");
		expect(el.textContent).toContain("steer: first");
		textarea.value = "Whatever the user wants";
		textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
		(el.querySelector("button.send") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(api.steerSubagent).toHaveBeenCalledWith("k-live-steer", "bg-live", "Whatever the user wants");
	});

	it("subagent drill-in renders failed arbitration with safe host metadata", () => {
		const store = makeStore() as any;
		const session = populatedSession("k-failed-arbitration");
		applySessionEvent(session, {
			type: "subagent_arbitration",
			agentId: "bg1",
			status: "failure",
			proposed: { agent: "Explore", model: "provider/frontier", thinking: "high" },
			final: null,
			changed: [],
			errorCode: "invalid_guide",
			errorMessage: "Routing guide coverage is stale.",
			rawResponse: "RAW ARBITER MODEL OUTPUT",
		});
		const fakeStore = {
			...store,
			sessions: { "k-failed-arbitration": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
		};

		const el = mount(() => <SubagentScreen store={fakeStore} sessionKey="k-failed-arbitration" agentId="bg1" />);

		expect(el.textContent).toContain("arbiter: failed — Routing guide coverage is stale.");
		expect(el.textContent).not.toContain("RAW ARBITER MODEL OUTPUT");
	});

	it("session hydration aborts on unmount without surfacing an error", async () => {
		let capturedSignal: AbortSignal | undefined;
		vi.mocked(api.hydrate).mockImplementation((_key: string, signal?: AbortSignal) => {
			capturedSignal = signal;
			return rejectOnAbort(signal);
		});
		const store = makeStore();
		const { container, dispose } = mountDisposable(() => <SessionScreen store={store} sessionKey="abort-session" />);

		dispose();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(capturedSignal?.aborted).toBe(true);
		expect(container.textContent).not.toContain("Abort");
		expect(container.querySelector(".error")).toBeNull();
	});

	it("subagent hydration aborts on unmount without surfacing an error", async () => {
		let capturedSignal: AbortSignal | undefined;
		vi.mocked(api.subagentMessages).mockImplementation((_key: string, _agentId: string, signal?: AbortSignal) => {
			capturedSignal = signal;
			return rejectOnAbort(signal);
		});
		const store = makeStore();
		const { container, dispose } = mountDisposable(() => (
			<SubagentScreen store={store} sessionKey="abort-session" agentId="bg1" />
		));

		dispose();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(capturedSignal?.aborted).toBe(true);
		expect(container.textContent).not.toContain("Abort");
		expect(container.querySelector(".pair-error")).toBeNull();
	});

	it("genuine session hydration failures still surface as action errors", async () => {
		vi.mocked(api.hydrate).mockRejectedValueOnce(new Error("hydrate exploded"));
		const store = makeStore();
		const el = mount(() => <SessionScreen store={store} sessionKey="bad-hydrate" />);

		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain("hydrate exploded");
	});

	it("files renders places, table, and the fixed warning copy", async () => {
		const store = makeStore();
		const el = mount(() => <FilesScreen store={store} />);
		// createResource resolves async — flush microtasks.
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(el.textContent).toContain("whole host filesystem");
		expect(el.textContent).toContain("never overwritten silently");
		expect(el.textContent).toContain("readme.md");
		expect(el.textContent).toContain("new session here");
	});

	it("files creates a new session in the selected directory without refetching the fleet", async () => {
		vi.mocked(api.listFiles).mockResolvedValue({
			path: "/workspace/selected",
			entries: [],
			contextTrust: { canonicalTarget: "/workspace/selected", state: "untrusted" },
		});
		const runtime: Awaited<ReturnType<typeof api.createRuntime>> = {
			key: "created-here",
			cwd: "/workspace/selected",
			state: {
				sessionId: "created-here",
				tasks: [],
				thinkingLevel: "off",
				isStreaming: false,
				isCompacting: false,
				steeringMode: "all",
				followUpMode: "all",
				autoCompactionEnabled: true,
				messageCount: 0,
				pendingMessageCount: 0,
			},
			backgroundAgents: [],
			needsAttention: false,
			createdAt: new Date().toISOString(),
			lastActivity: new Date().toISOString(),
		};
		vi.mocked(api.createRuntime).mockResolvedValueOnce(runtime);
		const store = makeStore() as any;
		const upsertRuntime = vi.fn();
		const refreshDiskSessions = vi.fn(async () => {});
		const navigate = vi.fn();
		const el = mount(() => (
			<FilesScreen
				store={{ ...store, upsertRuntime, refreshDiskSessions, navigate }}
				initialPath="/workspace/selected"
			/>
		));
		await new Promise((resolve) => setTimeout(resolve, 10));
		vi.mocked(api.fleet).mockClear();

		[...el.querySelectorAll("button")].find((button) => button.textContent?.includes("new session here"))!.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.createRuntime).toHaveBeenCalledWith("/workspace/selected");
		expect(upsertRuntime).toHaveBeenCalledWith(runtime);
		expect(refreshDiskSessions).toHaveBeenCalledOnce();
		expect(navigate).not.toHaveBeenCalled();
		expect(api.fleet).not.toHaveBeenCalled();
	});

	it("files trusts an untrusted folder and updates its scope immediately", async () => {
		vi.mocked(api.listFiles).mockResolvedValue({
			path: "/workspace",
			entries: [],
			contextTrust: { canonicalTarget: "/workspace", state: "untrusted" },
		});
		const store = makeStore();
		const el = mount(() => <FilesScreen store={store} initialPath="/workspace" />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain("Nested context is untrusted");
		const callsBeforeMutation = vi.mocked(api.listFiles).mock.calls.length;
		const trust = [...el.querySelectorAll("button")].find(
			(button) => button.textContent === "trust this folder and descendants",
		)!;
		trust.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.trustContextFolder).toHaveBeenCalledWith("/workspace");
		expect(el.textContent).toContain("Nested context trusted for this folder");
		expect(el.textContent).toContain("/workspace and all descendants are trusted");
		expect(api.listFiles).toHaveBeenCalledTimes(callsBeforeMutation);
	});

	it("files ignores a completed trust mutation after navigation", async () => {
		vi.mocked(api.listFiles).mockImplementation(async (currentPath: string) => ({
			path: currentPath,
			entries:
				currentPath === "/workspace"
					? [{ name: "child", type: "dir", size: 0, modified: new Date().toISOString() }]
					: [{ name: "b-file", type: "file", size: 1, modified: new Date().toISOString() }],
			contextTrust: { canonicalTarget: currentPath, state: "untrusted" as const },
		}));
		let resolveTrust!: (value: Awaited<ReturnType<typeof api.trustContextFolder>>) => void;
		const trustResult = new Promise<Awaited<ReturnType<typeof api.trustContextFolder>>>((resolve) => {
			resolveTrust = resolve;
		});
		vi.mocked(api.trustContextFolder).mockImplementationOnce(() => trustResult);

		const store = makeStore();
		const el = mount(() => <FilesScreen store={store} initialPath="/workspace" />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		[...el.querySelectorAll("button")]
			.find((button) => button.textContent === "trust this folder and descendants")!
			.click();
		[...el.querySelectorAll("button")].find((button) => button.textContent?.includes("child/"))!.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(el.textContent).toContain("b-file");

		resolveTrust({
			evaluation: { canonicalTarget: "/workspace", state: "trusted-root", grantingRoot: "/workspace" },
			settings: {},
			addedRoot: "/workspace",
		});
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain("b-file");
		expect(el.textContent).toContain("Nested context is untrusted");
	});

	it("files explains and removes an exact or inherited granting root", async () => {
		vi.mocked(api.listFiles).mockResolvedValue({
			path: "/workspace/child",
			entries: [],
			contextTrust: {
				canonicalTarget: "/workspace/child",
				state: "trusted-root",
				grantingRoot: "/workspace",
			},
		});
		const store = makeStore();
		const el = mount(() => <FilesScreen store={store} initialPath="/workspace/child" />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain("Nested context inherited from a trusted root");
		expect(el.textContent).toContain("covered by /workspace and its descendants");
		expect(el.textContent).toContain("This removes trust from /workspace and all of its descendants");
		const untrust = [...el.querySelectorAll("button")].find((button) => button.textContent === "untrust /workspace")!;
		untrust.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.untrustContextFolder).toHaveBeenCalledWith("/workspace/child");
		expect(el.textContent).toContain("Nested context is untrusted");
	});

	it("files explains exact-root untrust scope", async () => {
		vi.mocked(api.listFiles).mockResolvedValue({
			path: "/workspace",
			entries: [],
			contextTrust: { canonicalTarget: "/workspace", state: "trusted-root", grantingRoot: "/workspace" },
		});
		const store = makeStore();
		const el = mount(() => <FilesScreen store={store} initialPath="/workspace" />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain("Nested context trusted for this folder");
		expect(el.textContent).toContain("/workspace and all descendants are trusted");
		expect(el.textContent).toContain("This removes trust from /workspace and all of its descendants");
	});

	it("files never offers a false untrust under global expert trust", async () => {
		vi.mocked(api.listFiles).mockResolvedValue({
			path: "/workspace",
			entries: [],
			contextTrust: { canonicalTarget: "/workspace", state: "unrestricted" },
		});
		const store = makeStore();
		const el = mount(() => <FilesScreen store={store} initialPath="/workspace" />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain("Global expert trust is ON");
		expect(el.textContent).toContain("prompt-injection content");
		expect(el.textContent).toContain("Disable global expert trust in Settings");
		expect([...el.querySelectorAll("button")].some((button) => button.textContent?.startsWith("untrust"))).toBe(
			false,
		);
	});

	it("files refetches trust on navigation and surfaces trust mutation errors", async () => {
		vi.mocked(api.listFiles).mockImplementation(async (path: string) => ({
			path,
			entries:
				path === "/workspace" ? [{ name: "child", type: "dir", size: 0, modified: new Date().toISOString() }] : [],
			contextTrust:
				path === "/workspace"
					? { canonicalTarget: path, state: "untrusted" as const }
					: { canonicalTarget: path, state: "trusted-root" as const, grantingRoot: path },
		}));
		const store = makeStore();
		const el = mount(() => <FilesScreen store={store} initialPath="/workspace" />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const child = [...el.querySelectorAll("button")].find((button) => button.textContent?.includes("child/"))!;
		child.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.listFiles).toHaveBeenLastCalledWith("/workspace/child");
		expect(el.textContent).toContain("Nested context trusted for this folder");

		vi.mocked(api.untrustContextFolder).mockRejectedValueOnce(new Error("trust write failed"));
		const untrust = [...el.querySelectorAll("button")].find(
			(button) => button.textContent === "untrust /workspace/child",
		)!;
		untrust.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(el.textContent).toContain("trust write failed");
	});

	it("memories renders scopes, index warning, editor, conflict, and delete flow", async () => {
		vi.mocked(api.memoryListing).mockResolvedValueOnce({
			scope: { id: "global", kind: "global", label: "global", memoryDir: "/home/test/.dreb/memory", exists: true },
			indexContent: Array.from({ length: 201 }, (_, i) => `line ${i}`).join("\n"),
			indexRevision: "idx1",
			indexOverLimit: true,
			entries: [
				{
					file: "entry.md",
					metadata: { name: "Entry", description: "Test entry", type: "project" },
					modified: new Date().toISOString(),
					size: 64,
				},
			],
		});
		vi.mocked(api.saveMemoryDocument).mockRejectedValueOnce(
			Object.assign(new Error("Memory document is stale"), { status: 409 }),
		);
		const store = makeStore();
		const el = mount(() => <MemoriesScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(el.textContent).toContain("Edit dreb memory only");
		expect(el.textContent).toContain("Complete index warning");
		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
		textarea.value = `${textarea.value}\nextra`;
		textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "extra" }));
		[...el.querySelectorAll("button")].find((button) => button.textContent === "save")!.click();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(el.textContent).toContain("Your draft is still here");

		const entryButton = [...el.querySelectorAll("button")].find((button) =>
			button.textContent?.includes("entry.md"),
		)!;
		entryButton.click();
		await new Promise((resolve) => setTimeout(resolve, 20));
		entryButton.click();
		expect([...el.querySelectorAll("button")].some((button) => button.textContent === "delete entry")).toBe(true);
		[...el.querySelectorAll("button")].find((button) => button.textContent === "delete entry")!.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(el.textContent).toContain("Delete entry.md?");
		[...el.querySelectorAll("button")]
			.reverse()
			.find((button) => button.textContent === "delete entry")!
			.click();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(api.deleteMemoryEntry).toHaveBeenCalled();
	});

	it("opens rendered local index links in the current memory scope", async () => {
		const el = mount(() => <MemoriesScreen store={makeStore()} />);
		await new Promise((resolve) => setTimeout(resolve, 200));
		const link = el.querySelector('.memory-preview a[href="entry.md"]') as HTMLAnchorElement;

		link.click();
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(window.location.hash).toBe("#/");
		expect(api.memoryDocument).toHaveBeenLastCalledWith("global", "entry.md");
		expect(el.querySelector("textarea")?.value).toContain("name: Entry");
	});

	it("hides stale editor content and announces document loading", async () => {
		let resolveEntry!: (value: Awaited<ReturnType<typeof api.memoryDocument>>) => void;
		vi.mocked(api.memoryDocument).mockImplementationOnce(async (_scopeId, file) => ({
			kind: "index",
			file,
			content: "- [Entry](entry.md)\n",
			revision: "idx1",
		}));
		const pending = new Promise<Awaited<ReturnType<typeof api.memoryDocument>>>((resolve) => {
			resolveEntry = resolve;
		});
		vi.mocked(api.memoryDocument).mockImplementationOnce(() => pending);
		const el = mount(() => <MemoriesScreen store={makeStore()} />);
		await new Promise((resolve) => setTimeout(resolve, 20));

		const entryButton = [...el.querySelectorAll("button")].find((button) =>
			button.textContent?.includes("entry.md"),
		)!;
		entryButton.click();
		await Promise.resolve();
		expect(el.querySelector(".memory-loading")?.textContent).toContain("loading selected memory");
		expect(el.querySelector("textarea")).toBeNull();

		resolveEntry({
			kind: "entry",
			file: "entry.md",
			content: "---\nname: Entry\ndescription: Test entry\ntype: project\n---\n",
			revision: "rev1",
			metadata: { name: "Entry", description: "Test entry", type: "project" },
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(el.querySelector("textarea")).not.toBeNull();
	});

	it("memories keeps repeated multi-scope navigation bounded and ignores stale loads", async () => {
		vi.mocked(api.memoryListing).mockClear();
		vi.mocked(api.memoryDocument).mockClear();
		type Listing = Awaited<ReturnType<typeof api.memoryListing>>;
		let resolveGlobal!: (value: Listing) => void;
		const staleGlobal = new Promise<Listing>((resolve) => {
			resolveGlobal = resolve;
		});
		const listingFor = (scopeId: string): Listing => ({
			scope: {
				id: scopeId,
				kind: scopeId === "global" ? "global" : "project",
				label: scopeId,
				memoryDir: `/memory/${scopeId}`,
				exists: true,
				...(scopeId === "global" ? {} : { projectRoot: `/projects/${scopeId}` }),
			},
			indexContent: `# ${scopeId}\n`,
			indexRevision: `index-${scopeId}`,
			indexOverLimit: false,
			entries: [],
		});
		vi.mocked(api.memoryScopes).mockResolvedValueOnce({
			scopes: [
				{ id: "global", kind: "global", label: "global", memoryDir: "/memory/global", exists: true },
				{
					id: "project-a",
					kind: "project",
					label: "project-a",
					projectRoot: "/projects/project-a",
					memoryDir: "/memory/project-a",
					exists: true,
				},
			],
		});
		let listingCalls = 0;
		vi.mocked(api.memoryListing).mockImplementation((scopeId) => {
			listingCalls += 1;
			return scopeId === "global" && listingCalls === 1 ? staleGlobal : Promise.resolve(listingFor(scopeId));
		});
		vi.mocked(api.memoryDocument).mockImplementation(async (scopeId, file) => ({
			kind: "index",
			file,
			content: `${scopeId}:${file}:${"x".repeat(256 * 1024)}`,
			revision: `revision-${scopeId}`,
		}));

		const el = mount(() => <MemoriesScreen store={makeStore()} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const project = [...el.querySelectorAll("button")].find((button) => button.textContent?.includes("project-a"))!;
		project.click();
		await new Promise((resolve) => setTimeout(resolve, 20));
		resolveGlobal(listingFor("global"));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(el.querySelector("textarea")?.value.startsWith("project-a:MEMORY.md:")).toBe(true);

		const global = [...el.querySelectorAll("button")].find((button) =>
			button.textContent?.includes("/memory/global"),
		)!;
		for (let i = 0; i < 6; i++) {
			(i % 2 === 0 ? global : project).click();
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(api.memoryListing).toHaveBeenCalledTimes(8);
		expect(api.memoryDocument).toHaveBeenCalledTimes(7);
		expect(el.querySelectorAll(".memory-editor textarea")).toHaveLength(1);
		expect(el.querySelectorAll(".memory-preview .markdown-body")).toHaveLength(1);
		expect(el.querySelector("textarea")?.value.startsWith("project-a:MEMORY.md:")).toBe(true);
	});

	it("throttles live memory preview rendering while typing", async () => {
		vi.useFakeTimers();
		const parse = vi.spyOn(marked, "parse");
		const el = mount(() => <MemoriesScreen store={makeStore()} />);
		await vi.advanceTimersByTimeAsync(200);
		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
		const baseline = parse.mock.calls.length;
		for (let i = 0; i < 20; i++) {
			textarea.value = `draft ${i}`;
			textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: String(i) }));
		}
		expect(parse.mock.calls.length).toBe(baseline);
		await vi.advanceTimersByTimeAsync(149);
		expect(parse.mock.calls.length).toBe(baseline);
		await vi.advanceTimersByTimeAsync(1);
		expect(parse.mock.calls.length).toBe(baseline + 1);
		expect(el.querySelector(".memory-preview")?.textContent).toContain("draft 19");
		parse.mockRestore();
	});

	it("memories shows missing and malformed empty states", async () => {
		vi.mocked(api.memoryListing).mockResolvedValueOnce({
			scope: { id: "global", kind: "global", label: "global", memoryDir: "/home/test/.dreb/memory", exists: false },
			indexContent: null,
			indexRevision: null,
			indexOverLimit: false,
			entries: [],
		});
		const store = makeStore();
		const el = mount(() => <MemoriesScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(el.textContent).toContain("Memory directory is missing");
	});

	it("memories surfaces scope-loading failures", async () => {
		vi.mocked(api.memoryScopes).mockRejectedValueOnce(new Error("memory inventory failed"));
		const store = makeStore();
		const el = mount(() => <MemoriesScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(el.textContent).toContain("memory inventory failed");
	});

	it("settings explains defaults and live-session context trust", async () => {
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(el.textContent).toContain("Ordinary defaults apply only to new sessions");
		expect(el.textContent).toContain("Context trust changes apply to subsequent lazy loads in live sessions");
		expect(el.textContent).toContain("already injected content cannot be retracted");
		expect(el.textContent).toContain("default model");
		expect(el.textContent).toContain("devices");
	});

	it("settings exposes and saves continue-after-auto-compaction off by default", async () => {
		vi.mocked(api.settings).mockResolvedValue({});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		const row = [...el.querySelectorAll(".setting-row")].find((candidate) =>
			candidate.textContent?.includes("continue after auto-compaction"),
		) as HTMLElement;
		expect(row).not.toBeNull();
		expect(row.textContent).toContain("can run and incur cost indefinitely");
		const select = row.querySelector("select") as HTMLSelectElement;
		expect(select.value).toBe("off");

		select.value = "on";
		select.dispatchEvent(new Event("change", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.saveSettings).toHaveBeenCalledWith({ continueAfterAutoCompaction: true });
	});

	it("settings reflects an enabled continue-after-auto-compaction value", async () => {
		vi.mocked(api.settings).mockResolvedValue({ continueAfterAutoCompaction: true });
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		const row = [...el.querySelectorAll(".setting-row")].find((candidate) =>
			candidate.textContent?.includes("continue after auto-compaction"),
		) as HTMLElement;
		expect((row.querySelector("select") as HTMLSelectElement).value).toBe("on");
	});

	it("settings exposes and saves the maximum concurrent subagent count", async () => {
		vi.mocked(api.settings).mockResolvedValue({ maxConcurrentSubagents: 4 });
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		const input = el.querySelector("#max-concurrent-subagents") as HTMLInputElement;
		expect(input.value).toBe("4");
		expect(el.textContent).toContain("0 removes the subagent tool");
		input.value = "1";
		input.dispatchEvent(new Event("change", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.saveSettings).toHaveBeenCalledWith({ maxConcurrentSubagents: 1 });
		vi.mocked(api.saveSettings).mockClear();
	});

	it("settings rejects an invalid maximum concurrent subagent count before saving", async () => {
		vi.mocked(api.settings).mockResolvedValue({ maxConcurrentSubagents: 4 });
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		const input = el.querySelector("#max-concurrent-subagents") as HTMLInputElement;
		for (const invalid of ["-1", "1.5", ""]) {
			input.value = invalid;
			input.dispatchEvent(new Event("change", { bubbles: true }));
			expect(el.querySelector(".settings-error")?.textContent).toContain("non-negative whole number");
			expect(input.value).toBe("4");
		}
		expect(api.saveSettings).not.toHaveBeenCalled();
	});

	it("settings exposes and saves single model mode off by default", async () => {
		vi.mocked(api.settings).mockResolvedValue({});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		const row = [...el.querySelectorAll(".setting-row")].find((candidate) =>
			candidate.textContent?.includes("single model mode"),
		) as HTMLElement;
		expect(row).not.toBeNull();
		expect(row.textContent).toContain("dispatch arbiter are bypassed");
		const select = row.querySelector("select") as HTMLSelectElement;
		expect(select.value).toBe("off");

		select.value = "on";
		select.dispatchEvent(new Event("change", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.saveSettings).toHaveBeenCalledWith({ singleModelMode: true });
	});

	it("settings reflects an enabled single model mode value", async () => {
		vi.mocked(api.settings).mockResolvedValue({ singleModelMode: true });
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		const row = [...el.querySelectorAll(".setting-row")].find((candidate) =>
			candidate.textContent?.includes("single model mode"),
		) as HTMLElement;
		expect((row.querySelector("select") as HTMLSelectElement).value).toBe("on");
	});

	it("settings exposes default-enabled tab title controls and the automatic route", async () => {
		vi.mocked(api.settings).mockResolvedValue({});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		const section = el.querySelector(".tab-title-settings") as HTMLElement;
		expect(section).not.toBeNull();
		expect(section.textContent).toContain("title model");
		expect(section.textContent).toContain("automatic (Explore route)");
		const enabled = section.querySelector("select") as HTMLSelectElement;
		expect(enabled.value).toBe("on");
	});

	it("settings persists tab title model and enable edits as partial nested updates", async () => {
		let durable: SettingsDto = { tabTitle: { enabled: false, triggerAfter: 7, maxTitleLength: 90 } };
		vi.mocked(api.settings).mockImplementation(async () => durable);
		vi.mocked(api.settingsModels).mockResolvedValue({
			models: [
				{
					provider: "openrouter",
					id: "vendor/title-model",
					name: "Title Model",
					contextWindow: 128000,
					reasoning: false,
				},
			],
		});
		vi.mocked(api.saveSettings).mockImplementation(async (update) => {
			durable = { tabTitle: { ...durable.tabTitle, ...(update.tabTitle ?? {}) } };
			return durable;
		});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		let section = el.querySelector(".tab-title-settings") as HTMLElement;
		expect((section.querySelector("select") as HTMLSelectElement).value).toBe("off");
		(section.querySelector(".model-picker-button") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(el.textContent).toContain("select tab title model");
		const modelRow = [...el.querySelectorAll<HTMLButtonElement>(".model-row")].find((row) =>
			row.textContent?.includes("vendor/title-model"),
		)!;
		modelRow.click();
		await vi.waitFor(() =>
			expect(api.saveSettings).toHaveBeenCalledWith({
				tabTitle: { model: "openrouter/vendor/title-model" },
			}),
		);
		expect(durable.tabTitle).toEqual({
			enabled: false,
			model: "openrouter/vendor/title-model",
			triggerAfter: 7,
			maxTitleLength: 90,
		});

		section = el.querySelector(".tab-title-settings") as HTMLElement;
		const enabled = section.querySelector("select") as HTMLSelectElement;
		enabled.value = "on";
		enabled.dispatchEvent(new Event("change", { bubbles: true }));
		await vi.waitFor(() => expect(api.saveSettings).toHaveBeenLastCalledWith({ tabTitle: { enabled: true } }));
		expect(durable.tabTitle).toMatchObject({ enabled: true, model: "openrouter/vendor/title-model" });
		await vi.waitFor(() => {
			const currentSection = el.querySelector(".tab-title-settings") as HTMLElement;
			expect((currentSection.querySelector("select") as HTMLSelectElement).value).toBe("on");
			expect(currentSection.textContent).toContain("openrouter/vendor/title-model");
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		vi.mocked(api.saveSettings).mockClear();
	});

	it("settings rolls back a rejected tab title edit and shows the error", async () => {
		vi.mocked(api.settings).mockClear();
		vi.mocked(api.saveSettings).mockClear();
		const durable = { tabTitle: { enabled: false, model: "provider/title-model" } };
		vi.mocked(api.settings).mockResolvedValue(durable);
		vi.mocked(api.saveSettings).mockRejectedValueOnce(new Error("tab title setting rejected"));
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const enabled = el.querySelector(".tab-title-settings select") as HTMLSelectElement;

		enabled.value = "on";
		enabled.dispatchEvent(new Event("change", { bubbles: true }));
		expect(enabled.value).toBe("on");

		await vi.waitFor(() =>
			expect(el.querySelector(".settings-error")?.textContent).toContain("tab title setting rejected"),
		);
		expect(api.saveSettings).toHaveBeenCalledWith({ tabTitle: { enabled: true } });
		expect(enabled.value).toBe("off");
		vi.mocked(api.saveSettings).mockClear();
	});

	it("settings clears a pinned tab title model back to the automatic route", async () => {
		vi.mocked(api.settings).mockClear();
		vi.mocked(api.saveSettings).mockClear();
		let durable: SettingsDto = { tabTitle: { enabled: true, model: "provider/title-model" } };
		vi.mocked(api.settings).mockImplementation(async () => durable);
		vi.mocked(api.settingsModels).mockResolvedValue({
			models: [
				{
					provider: "provider",
					id: "title-model",
					name: "Title Model",
					contextWindow: 128000,
					reasoning: false,
				},
			],
		});
		vi.mocked(api.saveSettings).mockImplementation(async (update) => {
			const merged = { ...durable.tabTitle, ...(update.tabTitle ?? {}) };
			if (update.tabTitle?.model === null) delete merged.model;
			durable = { tabTitle: { ...merged, model: merged.model ?? undefined } };
			return durable;
		});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		const section = el.querySelector(".tab-title-settings") as HTMLElement;
		const pickerButton = section.querySelector(".model-picker-button") as HTMLButtonElement;
		expect(pickerButton.textContent).toContain("provider/title-model");
		pickerButton.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain("select tab title model");
		const clearRow = el.querySelector(".model-clear-row") as HTMLButtonElement;
		expect(clearRow.textContent).toContain("automatic (Explore route)");
		clearRow.click();

		await vi.waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith({ tabTitle: { model: null } }));
		await vi.waitFor(() => {
			const button = el.querySelector(".tab-title-settings .model-picker-button") as HTMLButtonElement;
			expect(button.textContent).toContain("automatic (Explore route)");
		});
		expect(durable.tabTitle).toEqual({ enabled: true });
		vi.mocked(api.saveSettings).mockClear();
	});

	it("serializes overlapping tab title edits without restoring stale state", async () => {
		vi.mocked(api.settings).mockClear();
		vi.mocked(api.saveSettings).mockClear();
		vi.mocked(api.settings).mockResolvedValue({
			tabTitle: { enabled: true, model: "provider/title-model", triggerAfter: 9, maxTitleLength: 60 },
		});
		vi.mocked(api.settingsModels).mockResolvedValue({
			models: [
				{
					provider: "openrouter",
					id: "vendor/title-model",
					name: "Title Model",
					contextWindow: 128000,
					reasoning: false,
				},
			],
		});
		let resolveFirst!: (value: Awaited<ReturnType<typeof api.saveSettings>>) => void;
		let resolveSecond!: (value: Awaited<ReturnType<typeof api.saveSettings>>) => void;
		const firstSave = new Promise<Awaited<ReturnType<typeof api.saveSettings>>>((resolve) => {
			resolveFirst = resolve;
		});
		const secondSave = new Promise<Awaited<ReturnType<typeof api.saveSettings>>>((resolve) => {
			resolveSecond = resolve;
		});
		vi.mocked(api.saveSettings)
			.mockImplementationOnce(() => firstSave)
			.mockImplementationOnce(() => secondSave);

		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		// First edit: disable while nothing is in flight → save 1 starts.
		const section = el.querySelector(".tab-title-settings") as HTMLElement;
		const enabled = section.querySelector("select") as HTMLSelectElement;
		enabled.value = "off";
		enabled.dispatchEvent(new Event("change", { bubbles: true }));

		// Second edit before save 1 resolves: pin a different model via the picker.
		(section.querySelector(".model-picker-button") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		const modelRow = [...el.querySelectorAll<HTMLButtonElement>(".model-row")].find((row) =>
			row.textContent?.includes("vendor/title-model"),
		)!;
		modelRow.click();
		await Promise.resolve();

		expect(api.saveSettings).toHaveBeenCalledTimes(1);
		expect(api.saveSettings).toHaveBeenNthCalledWith(1, { tabTitle: { enabled: false } });

		// Save 1 resolves with a snapshot predating the model edit; the newer
		// optimistic model selection must survive instead of rolling back.
		resolveFirst({
			tabTitle: { enabled: false, model: "provider/title-model", triggerAfter: 9, maxTitleLength: 60 },
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(api.saveSettings).toHaveBeenNthCalledWith(2, {
			tabTitle: { model: "openrouter/vendor/title-model" },
		});

		const pickerButton = () => el.querySelector(".tab-title-settings .model-picker-button") as HTMLButtonElement;
		expect(pickerButton().textContent).toContain("openrouter/vendor/title-model");
		expect((el.querySelector(".tab-title-settings select") as HTMLSelectElement).value).toBe("off");

		resolveSecond({
			tabTitle: { enabled: false, model: "openrouter/vendor/title-model", triggerAfter: 9, maxTitleLength: 60 },
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(pickerButton().textContent).toContain("openrouter/vendor/title-model");
		vi.mocked(api.saveSettings).mockClear();
	});

	it("settings exposes complete global Dispatch Arbiter controls and readiness", async () => {
		vi.mocked(api.settings).mockResolvedValue({
			subagentArbiter: {
				enabled: true,
				model: "provider/router",
				thinking: "medium",
				guidePath: "~/routing.md",
			},
		});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		const section = el.querySelector(".dispatch-arbiter-settings") as HTMLElement;
		expect(section).not.toBeNull();
		expect(section.textContent).toContain("Global-only");
		expect(section.textContent).toContain("enabled");
		expect(section.textContent).toContain("arbiter model");
		expect(section.textContent).toContain("arbiter thinking");
		expect(section.textContent).toContain("routing guide path");
		expect(section.textContent).toContain("live scope and guide are validated before every child spawn");
		expect((section.querySelector("#dispatch-arbiter-guide-path") as HTMLInputElement).value).toBe("~/routing.md");
	});

	it("settings refuses to enable the Dispatch Arbiter until a model is selected", async () => {
		vi.mocked(api.settings).mockResolvedValue({ subagentArbiter: { enabled: false } });
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const section = el.querySelector(".dispatch-arbiter-settings") as HTMLElement;
		const enabledRow = [...section.querySelectorAll(".setting-row")].find((row) =>
			row.textContent?.includes("disabled by default"),
		)!;
		const select = enabledRow.querySelector("select") as HTMLSelectElement;
		select.value = "on";
		select.dispatchEvent(new Event("change", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.querySelector(".settings-error")?.textContent).toContain("Choose an exact Dispatch Arbiter model");
		expect(select.value).toBe("off");
		expect(api.saveSettings).not.toHaveBeenCalled();
		expect(el.textContent).toContain("select Dispatch Arbiter model");
	});

	it("settings explicitly disables even when retained fields are malformed", async () => {
		vi.mocked(api.settings).mockResolvedValue({
			subagentArbiter: {
				enabled: true,
				model: "malformed-model-id",
				thinking: "invalid-thinking",
				guidePath: "",
			} as never,
		});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const section = el.querySelector(".dispatch-arbiter-settings") as HTMLElement;
		const enabledRow = [...section.querySelectorAll(".setting-row")].find((row) =>
			row.textContent?.includes("disabled by default"),
		)!;
		const enabled = enabledRow.querySelector("select") as HTMLSelectElement;

		enabled.value = "off";
		enabled.dispatchEvent(new Event("change", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.saveSettings).toHaveBeenCalledWith({
			subagentArbiter: {
				enabled: false,
				model: "malformed-model-id",
				thinking: "invalid-thinking",
				guidePath: "",
			},
		});
		expect(enabled.value).toBe("off");
	});

	it("keeps the disable control reachable with a non-string retained guide path", async () => {
		vi.mocked(api.settings).mockResolvedValue({
			subagentArbiter: {
				enabled: true,
				model: "provider/router",
				thinking: "high",
				guidePath: 123,
			} as never,
		});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const section = el.querySelector(".dispatch-arbiter-settings") as HTMLElement;
		const enabledRow = [...section.querySelectorAll(".setting-row")].find((row) =>
			row.textContent?.includes("disabled by default"),
		)!;
		const enabled = enabledRow.querySelector("select") as HTMLSelectElement;

		expect((section.querySelector("#dispatch-arbiter-guide-path") as HTMLInputElement).value).toBe("");
		expect(section.querySelector("[data-testid='dispatch-arbiter-readiness']")?.textContent).toContain(
			"routing guide path is invalid",
		);
		enabled.value = "off";
		enabled.dispatchEvent(new Event("change", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.saveSettings).toHaveBeenCalledWith({
			subagentArbiter: { enabled: false, model: "provider/router", thinking: "high", guidePath: 123 },
		});
		expect(enabled.value).toBe("off");
	});

	it("settings model picker and toggle persist the exact global Dispatch Arbiter policy", async () => {
		vi.mocked(api.settings).mockResolvedValue({
			subagentArbiter: { enabled: false, thinking: "medium", guidePath: "~/routing.md" },
		});
		vi.mocked(api.settingsModels).mockResolvedValue({
			models: [{ provider: "provider", id: "router", name: "Router", contextWindow: 128000, reasoning: true }],
		});
		vi.mocked(api.saveSettings).mockImplementation(async (update) => ({
			subagentArbiter: {
				enabled: false,
				thinking: "medium",
				guidePath: "~/routing.md",
				...(update.subagentArbiter ?? {}),
			},
		}));
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const section = el.querySelector(".dispatch-arbiter-settings") as HTMLElement;
		(section.querySelector(".model-picker-button") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		(el.querySelector(".model-row") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.saveSettings).toHaveBeenCalledWith({
			subagentArbiter: {
				enabled: false,
				model: "provider/router",
				thinking: "medium",
				guidePath: "~/routing.md",
			},
		});

		const refreshedSection = el.querySelector(".dispatch-arbiter-settings") as HTMLElement;
		const enabledRow = [...refreshedSection.querySelectorAll(".setting-row")].find((row) =>
			row.textContent?.includes("disabled by default"),
		)!;
		const select = enabledRow.querySelector("select") as HTMLSelectElement;
		select.value = "on";
		select.dispatchEvent(new Event("change", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.saveSettings).toHaveBeenLastCalledWith({
			subagentArbiter: {
				enabled: true,
				model: "provider/router",
				thinking: "medium",
				guidePath: "~/routing.md",
			},
		});
	});

	it("serializes overlapping Dispatch Arbiter edits without restoring stale disabled state", async () => {
		vi.mocked(api.saveSettings).mockClear();
		vi.mocked(api.settings).mockResolvedValue({
			subagentArbiter: { enabled: false, model: "provider/router", thinking: "off" },
		});
		let resolveFirst!: (value: Awaited<ReturnType<typeof api.saveSettings>>) => void;
		let resolveSecond!: (value: Awaited<ReturnType<typeof api.saveSettings>>) => void;
		const firstSave = new Promise<Awaited<ReturnType<typeof api.saveSettings>>>((resolve) => {
			resolveFirst = resolve;
		});
		const secondSave = new Promise<Awaited<ReturnType<typeof api.saveSettings>>>((resolve) => {
			resolveSecond = resolve;
		});
		vi.mocked(api.saveSettings)
			.mockImplementationOnce(() => firstSave)
			.mockImplementationOnce(() => secondSave);

		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const section = el.querySelector(".dispatch-arbiter-settings") as HTMLElement;
		const enabledRow = [...section.querySelectorAll(".setting-row")].find((row) =>
			row.textContent?.includes("disabled by default"),
		)!;
		const enabled = enabledRow.querySelector("select") as HTMLSelectElement;
		enabled.value = "on";
		enabled.dispatchEvent(new Event("change", { bubbles: true }));

		const thinkingRow = [...section.querySelectorAll(".setting-row")].find((row) =>
			row.textContent?.includes("arbiter thinking"),
		)!;
		const thinking = thinkingRow.querySelector("select") as HTMLSelectElement;
		thinking.value = "high";
		thinking.dispatchEvent(new Event("change", { bubbles: true }));
		await Promise.resolve();

		expect(api.saveSettings).toHaveBeenCalledTimes(1);
		expect(api.saveSettings).toHaveBeenNthCalledWith(1, {
			subagentArbiter: { enabled: true, model: "provider/router", thinking: "off" },
		});
		resolveFirst({ subagentArbiter: { enabled: true, model: "provider/router", thinking: "off" } });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(api.saveSettings).toHaveBeenNthCalledWith(2, {
			subagentArbiter: { enabled: true, model: "provider/router", thinking: "high" },
		});

		resolveSecond({ subagentArbiter: { enabled: true, model: "provider/router", thinking: "high" } });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(el.querySelector("[data-testid='dispatch-arbiter-readiness']")?.textContent).toContain("status: enabled");
	});

	it("rolls back an optimistic Dispatch Arbiter edit when the durable save is rejected", async () => {
		vi.mocked(api.settings).mockClear();
		vi.mocked(api.saveSettings).mockClear();
		const durableSettings = {
			subagentArbiter: { enabled: false, model: "provider/router", thinking: "off" as const },
		};
		vi.mocked(api.settings).mockResolvedValue(durableSettings);
		vi.mocked(api.saveSettings).mockRejectedValueOnce(new Error("arbiter policy rejected by server"));
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const section = el.querySelector(".dispatch-arbiter-settings") as HTMLElement;
		const enabledRow = [...section.querySelectorAll(".setting-row")].find((row) =>
			row.textContent?.includes("disabled by default"),
		)!;
		const enabled = enabledRow.querySelector("select") as HTMLSelectElement;

		enabled.value = "on";
		enabled.dispatchEvent(new Event("change", { bubbles: true }));
		expect(enabled.value).toBe("on");

		await vi.waitFor(() =>
			expect(el.querySelector(".settings-error")?.textContent).toContain("arbiter policy rejected by server"),
		);
		expect(api.saveSettings).toHaveBeenCalledWith({
			subagentArbiter: { enabled: true, model: "provider/router", thinking: "off" },
		});
		expect(api.settings).toHaveBeenCalledTimes(3); // main + scoped editor reads, then main rollback refetch
		expect(enabled.value).toBe("off");
		expect(el.querySelector("[data-testid='dispatch-arbiter-readiness']")?.textContent).toContain("status: disabled");
	});

	it("settings persists Dispatch Arbiter thinking and guide-path controls", async () => {
		vi.mocked(api.settings).mockResolvedValue({
			subagentArbiter: { enabled: false, model: "provider/router", thinking: "off" },
		});
		vi.mocked(api.saveSettings).mockImplementation(async (update) => update);
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		let section = el.querySelector(".dispatch-arbiter-settings") as HTMLElement;
		const thinkingRow = [...section.querySelectorAll(".setting-row")].find((row) =>
			row.textContent?.includes("arbiter thinking"),
		)!;
		const thinking = thinkingRow.querySelector("select") as HTMLSelectElement;
		thinking.value = "high";
		thinking.dispatchEvent(new Event("change", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.saveSettings).toHaveBeenCalledWith({
			subagentArbiter: { enabled: false, model: "provider/router", thinking: "high" },
		});

		section = el.querySelector(".dispatch-arbiter-settings") as HTMLElement;
		const path = section.querySelector("#dispatch-arbiter-guide-path") as HTMLInputElement;
		path.value = "~/custom-guide.md";
		path.dispatchEvent(new Event("change", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.saveSettings).toHaveBeenLastCalledWith({
			subagentArbiter: {
				enabled: false,
				model: "provider/router",
				thinking: "high",
				guidePath: "~/custom-guide.md",
			},
		});
	});

	it("settings reports an initial durable-load failure", async () => {
		vi.mocked(api.settings).mockRejectedValueOnce(new Error("settings file contains malformed JSON"));
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.querySelector(".settings-error")?.textContent).toContain("settings file contains malformed JSON");
		expect(el.textContent).toContain("Settings could not be loaded — see the error above.");
	});

	it("settings defaults global expert context trust to off and warns about prompt injection", async () => {
		vi.mocked(api.settings).mockResolvedValue({});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		const row = [...el.querySelectorAll(".setting-row")].find((candidate) =>
			candidate.textContent?.includes("global expert nested-context trust"),
		)!;
		expect((row.querySelector("select") as HTMLSelectElement).value).toBe("off");
		expect(el.textContent).toContain("Expert global override");
		expect(el.textContent).toContain(".dreb/settings.json cannot enable, disable, or extend nested-context trust");
		expect(el.textContent).toContain("cloned repository cannot grant itself trust");
		expect(el.textContent).toContain("untrusted prompt-injection content");
	});

	it("settings lists trusted context folders and revokes a selected configured root", async () => {
		vi.mocked(api.removeTrustedContextFolder).mockClear();
		vi.mocked(api.untrustContextFolder).mockClear();
		vi.mocked(api.settings).mockResolvedValue({
			trustedContextFolders: ["/workspace/controlled", "/workspace/other"],
		});
		vi.mocked(api.removeTrustedContextFolder).mockResolvedValueOnce({
			settings: { trustedContextFolders: ["/workspace/other"] },
			removedFolder: "/workspace/controlled",
		});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain("/workspace/controlled");
		expect(el.textContent).toContain("/workspace/other");
		const revoke = [...el.querySelectorAll("button")].find((button) => button.textContent === "revoke trust")!;
		revoke.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.removeTrustedContextFolder).toHaveBeenCalledWith("/workspace/controlled");
		expect(api.untrustContextFolder).not.toHaveBeenCalled();
		expect(el.textContent).not.toContain("/workspace/controlled");
		expect(el.textContent).toContain("/workspace/other");
	});

	it("settings revokes stale configured trusted folders without resolving them", async () => {
		vi.mocked(api.removeTrustedContextFolder).mockClear();
		vi.mocked(api.untrustContextFolder).mockClear();
		vi.mocked(api.settings).mockResolvedValue({ trustedContextFolders: ["relative/legacy", "/workspace/other"] });
		vi.mocked(api.removeTrustedContextFolder).mockResolvedValueOnce({
			settings: { trustedContextFolders: ["/workspace/other"] },
			removedFolder: "relative/legacy",
		});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain("relative/legacy");
		const staleRow = [...el.querySelectorAll(".trusted-context-folder-row")].find((row) =>
			row.textContent?.includes("relative/legacy"),
		)!;
		(staleRow.querySelector("button") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.removeTrustedContextFolder).toHaveBeenCalledWith("relative/legacy");
		expect(api.untrustContextFolder).not.toHaveBeenCalled();
		expect(el.textContent).not.toContain("relative/legacy");
		expect(el.textContent).toContain("/workspace/other");
	});

	it("settings revokes configured roots while global expert context trust is on", async () => {
		vi.mocked(api.removeTrustedContextFolder).mockClear();
		vi.mocked(api.untrustContextFolder).mockClear();
		vi.mocked(api.settings).mockResolvedValue({
			autoLoadNestedContext: true,
			trustedContextFolders: ["/workspace/controlled"],
		});
		vi.mocked(api.removeTrustedContextFolder).mockResolvedValueOnce({
			settings: { autoLoadNestedContext: true, trustedContextFolders: [] },
			removedFolder: "/workspace/controlled",
		});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		[...el.querySelectorAll("button")].find((button) => button.textContent === "revoke trust")!.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.removeTrustedContextFolder).toHaveBeenCalledWith("/workspace/controlled");
		expect(api.untrustContextFolder).not.toHaveBeenCalled();
		expect(el.textContent).not.toContain("/workspace/controlled");
	});

	it("settings shows the trusted-context empty state", async () => {
		vi.mocked(api.settings).mockResolvedValue({ trustedContextFolders: [] });
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain(
			"No trusted folders. Use the Files view to trust a project folder and its descendants.",
		);
	});

	it("settings surfaces a trusted-context revoke error without mutating the list", async () => {
		vi.mocked(api.settings).mockResolvedValue({ trustedContextFolders: ["/workspace/controlled"] });
		vi.mocked(api.removeTrustedContextFolder).mockRejectedValueOnce(new Error("trust write failed"));
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		[...el.querySelectorAll("button")].find((button) => button.textContent === "revoke trust")!.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain("trust write failed");
		expect(el.textContent).toContain("/workspace/controlled");
		expect(el.textContent).not.toContain(
			"No trusted folders. Use the Files view to trust a project folder and its descendants.",
		);
		const revoke = [...el.querySelectorAll("button")].find((button) => button.textContent === "revoke trust")!;
		expect(revoke.disabled).toBe(false);
	});

	it("settings trusts a folder added by path", async () => {
		vi.mocked(api.trustContextFolder).mockResolvedValueOnce({
			evaluation: {
				canonicalTarget: "/workspace/controlled",
				state: "trusted-root",
				grantingRoot: "/workspace/controlled",
			},
			settings: { trustedContextFolders: ["/workspace/controlled"] },
			addedRoot: "/workspace/controlled",
		});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		const input = el.querySelector("#trusted-context-folder-path") as HTMLInputElement;
		input.value = "/workspace/controlled";
		input.dispatchEvent(new Event("input", { bubbles: true }));
		(input.closest("form") as HTMLFormElement).dispatchEvent(
			new Event("submit", { bubbles: true, cancelable: true }),
		);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.trustContextFolder).toHaveBeenCalledWith("/workspace/controlled");
		expect(el.textContent).toContain("/workspace/controlled");
	});

	it("settings keeps the add-by-path form stable when trusting a folder fails", async () => {
		vi.mocked(api.settings).mockResolvedValue({ trustedContextFolders: [] });
		vi.mocked(api.trustContextFolder).mockRejectedValueOnce(new Error("path must be an existing directory"));
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		const input = el.querySelector("#trusted-context-folder-path") as HTMLInputElement;
		input.value = "/workspace/missing";
		input.dispatchEvent(new Event("input", { bubbles: true }));
		(input.closest("form") as HTMLFormElement).dispatchEvent(
			new Event("submit", { bubbles: true, cancelable: true }),
		);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain("path must be an existing directory");
		expect(el.textContent).toContain(
			"No trusted folders. Use the Files view to trust a project folder and its descendants.",
		);
		expect(input.value).toBe("/workspace/missing");
		const submit = [...el.querySelectorAll("button")].find((button) => button.textContent === "trust folder")!;
		expect(submit.disabled).toBe(false);
	});

	it("settings shows the trusted-context empty state after revoking the final root", async () => {
		vi.mocked(api.settings).mockResolvedValue({ trustedContextFolders: ["/workspace/controlled"] });
		vi.mocked(api.removeTrustedContextFolder).mockResolvedValueOnce({
			settings: { trustedContextFolders: [] },
			removedFolder: "/workspace/controlled",
		});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		[...el.querySelectorAll("button")].find((button) => button.textContent === "revoke trust")!.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).not.toContain("/workspace/controlled");
		expect(el.textContent).toContain(
			"No trusted folders. Use the Files view to trust a project folder and its descendants.",
		);
	});

	it("settings renders expanded default rows and agent model defaults", async () => {
		vi.mocked(api.agentTypes).mockResolvedValue({
			agentTypes: [{ name: "Explore", description: "Explore the codebase" }],
		});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain("auto-resize images");
		expect(el.textContent).toContain("block images");
		expect(el.textContent).toContain("skill slash commands");
		expect(el.textContent).toContain("global expert nested-context trust");
		expect(el.textContent).toContain("hide thinking blocks");
		expect(el.textContent).toContain("transport");
		expect(el.textContent).toContain("agent models");
		expect(el.textContent).toContain("Explore");
		expect(el.textContent).toContain("default");
		expect(el.textContent).toContain("TUI-only settings");
	});

	it("settings agent context select carries full path values with a full-path tooltip", async () => {
		const runtimeAt = (key: string, cwd: string) => ({
			key,
			cwd,
			state: {
				sessionId: key,
				thinkingLevel: "off" as const,
				isStreaming: false,
				isCompacting: false,
				steeringMode: "all" as const,
				followUpMode: "all" as const,
				autoCompactionEnabled: true,
				messageCount: 0,
				pendingMessageCount: 0,
			},
			backgroundAgents: [],
			needsAttention: false,
			createdAt: new Date().toISOString(),
			lastActivity: new Date().toISOString(),
		});
		vi.mocked(api.fleet).mockResolvedValue({
			runtimes: [runtimeAt("a", "/home/test/project-beta"), runtimeAt("b", "/home/test/project-alpha")],
			diskSessions: [],
		});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await store.refreshFleet();
		await new Promise((resolve) => setTimeout(resolve, 10));

		// Options display the full absolute cwd (no display transformation) and
		// the closed control exposes it on hover via the title tooltip.
		const select = el.querySelector<HTMLSelectElement>(".agent-context-row select")!;
		const options = [...select.querySelectorAll("option")];
		expect(options.map((option) => option.textContent)).toEqual([
			"global/home only",
			"/home/test/project-alpha",
			"/home/test/project-beta",
		]);
		expect(options.map((option) => option.value)).toEqual([
			"",
			"/home/test/project-alpha",
			"/home/test/project-beta",
		]);
		expect(select.getAttribute("title")).toBe("global/home only");
		select.value = "/home/test/project-alpha";
		select.dispatchEvent(new Event("change", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(select.getAttribute("title")).toBe("/home/test/project-alpha");
	});

	it("routes scoped-model context through App and reloads and saves after context selection", async () => {
		const available = [
			{ provider: "anthropic", id: "sonnet", name: "Sonnet", contextWindow: 1, reasoning: true },
			{ provider: "openai", id: "gpt", name: "GPT", contextWindow: 1, reasoning: false },
			{ provider: "google", id: "gemini", name: "Gemini", contextWindow: 1, reasoning: true },
		];
		const scopedSnapshot = (provider: string, id: string): SettingsDto => ({
			enabledModels: [`${provider}/${id}`],
			resolvedScopedModels: [{ provider, id }],
			scopeWarnings: [],
			hasProjectEnabledModelsOverride: true,
			enabledModelsSource: "project",
		});
		vi.mocked(api.settings).mockClear();
		vi.mocked(api.settingsModels).mockClear();
		vi.mocked(api.saveSettings).mockClear();
		vi.mocked(api.fleet).mockResolvedValue({
			runtimes: [{ cwd: "/project/b" } as RuntimeInfoDto],
			diskSessions: [],
		});
		vi.mocked(api.settings).mockImplementation(async (cwd?: string) =>
			cwd === "/project/b" ? scopedSnapshot("openai", "gpt") : scopedSnapshot("anthropic", "sonnet"),
		);
		vi.mocked(api.settingsModels).mockResolvedValue({ models: available });
		vi.mocked(api.saveSettings).mockImplementation(async (update, cwd) => ({
			...scopedSnapshot("openai", "gpt"),
			enabledModels: update.enabledModels ?? undefined,
			resolvedScopedModels: (update.enabledModels ?? []).map((key) => {
				const [provider, ...id] = key.split("/");
				return { provider: provider!, id: id.join("/") };
			}),
			warnings: cwd === "/project/b" ? ["project b shadow warning"] : [],
		}));
		window.location.hash = "#/settings/scoped-models?cwd=%2Fproject%2Fa";

		const el = mount(() => <App />);

		await vi.waitFor(() => {
			expect(api.settings).toHaveBeenCalledWith("/project/a");
			expect(api.settingsModels).toHaveBeenCalledWith("/project/a");
		});
		const context = el.querySelector<HTMLSelectElement>(".scoped-models-context select")!;
		expect(context.value).toBe("/project/a");
		await vi.waitFor(() => expect(context.querySelector('option[value="/project/b"]')).not.toBeNull());

		context.value = "/project/b";
		context.dispatchEvent(new Event("change", { bubbles: true }));
		await vi.waitFor(() => {
			expect(window.location.hash).toContain("cwd=%2Fproject%2Fb");
			expect(api.settings).toHaveBeenCalledWith("/project/b");
			expect(api.settingsModels).toHaveBeenCalledWith("/project/b");
			expect(context.value).toBe("/project/b");
		});

		await vi.waitFor(() =>
			expect(
				[...el.querySelectorAll<HTMLLabelElement>(".scoped-model-choice")].some((label) =>
					label.textContent?.includes("sonnet"),
				),
			).toBe(true),
		);
		const sonnet = [...el.querySelectorAll<HTMLLabelElement>(".scoped-model-choice")].find((label) =>
			label.textContent?.includes("sonnet"),
		)!;
		sonnet.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
		[...el.querySelectorAll<HTMLButtonElement>("button")]
			.find((candidate) => candidate.textContent?.trim() === "save")!
			.click();
		await vi.waitFor(() => {
			expect(api.saveSettings).toHaveBeenCalledWith(
				{ enabledModels: ["openai/gpt", "anthropic/sonnet"] },
				"/project/b",
			);
			expect(el.textContent).toContain("project b shadow warning");
		});

		const callsBeforeDirectRoute = vi.mocked(api.settingsModels).mock.calls.length;
		window.location.hash = "#/settings/scoped-models?cwd=%2Fproject%2Fa";
		window.dispatchEvent(new HashChangeEvent("hashchange"));
		await vi.waitFor(() => {
			expect(context.value).toBe("/project/a");
			expect(api.settingsModels).toHaveBeenCalledTimes(callsBeforeDirectRoute + 1);
			expect(api.settingsModels).toHaveBeenLastCalledWith("/project/a");
		});

		const callsBeforeGlobalRoute = vi.mocked(api.settingsModels).mock.calls.length;
		window.location.hash = "#/settings";
		window.dispatchEvent(new HashChangeEvent("hashchange"));
		await vi.waitFor(() => {
			expect(context.value).toBe("");
			expect(api.settingsModels).toHaveBeenCalledTimes(callsBeforeGlobalRoute + 1);
			expect(api.settingsModels).toHaveBeenLastCalledWith(undefined);
		});
	});

	it("pairing renders the PIN flow with both security copy blocks", () => {
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			auth: () => ({ mode: "remote", needsPairing: true, identity: "alice@example.com" }),
		};
		const el = mount(() => <PairingScreen store={fakeStore} />);
		expect(el.textContent).toContain("pair this device");
		expect(el.textContent).toContain("Why a PIN?");
		expect(el.textContent).toContain("What pairing grants");
		expect(el.textContent).toContain("alice@example.com");
	});

	it("pairing submits a 6-digit PIN and returns to fleet", async () => {
		vi.mocked(api.pair).mockClear();
		const store = makeStore() as any;
		const start = vi.fn(async () => {});
		const navigate = vi.fn();
		const fakeStore = {
			...store,
			start,
			navigate,
			auth: () => ({ mode: "remote", needsPairing: true, identity: "alice@example.com" }),
		};
		const el = mount(() => <PairingScreen store={fakeStore} />);
		const input = el.querySelector("#pairing-pin") as HTMLInputElement;
		input.value = "123456";
		input.dispatchEvent(new InputEvent("input", { bubbles: true }));
		(el.querySelector(".pair-actions .btn") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.pair).toHaveBeenCalledWith("123456");
		expect(start).toHaveBeenCalled();
		expect(navigate).toHaveBeenCalledWith({ screen: "fleet" });
	});

	it("pairing shows an error when the PIN is rejected", async () => {
		vi.mocked(api.pair).mockRejectedValueOnce(new Error("Incorrect pairing code"));
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			start: vi.fn(async () => {}),
			navigate: vi.fn(),
			auth: () => ({ mode: "remote", needsPairing: true, identity: "alice@example.com" }),
		};
		const el = mount(() => <PairingScreen store={fakeStore} />);
		const input = el.querySelector("#pairing-pin") as HTMLInputElement;
		input.value = "000000";
		input.dispatchEvent(new InputEvent("input", { bubbles: true }));
		(el.querySelector(".pair-actions .btn") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.querySelector(".pair-error")?.textContent).toContain("Incorrect pairing code");
		expect(fakeStore.start).not.toHaveBeenCalled();
	});

	it("pairing does not submit from the mobile Enter key", () => {
		stubMobile(true);
		vi.mocked(api.pair).mockClear();
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			auth: () => ({ mode: "remote", needsPairing: true, identity: "alice@example.com" }),
		};
		const el = mount(() => <PairingScreen store={fakeStore} />);
		const input = el.querySelector("#pairing-pin") as HTMLInputElement;
		input.value = "123456";
		input.dispatchEvent(new InputEvent("input", { bubbles: true }));
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		expect(api.pair).not.toHaveBeenCalled();
	});
});

describe("dashboard client regressions", () => {
	it("renders every connection state and exposes the failed recovery retry", async () => {
		let handlers: EventStreamHandlers | undefined;
		vi.mocked(connectEvents).mockImplementation((next) => {
			handlers = next;
			return () => {};
		});
		const store = makeStore();
		const el = mount(() => <ConnectionIndicator store={store} />);
		await store.start();
		if (!handlers) throw new Error("event handlers were not registered");

		const states = [
			["connected", "live"],
			["connecting", "connecting"],
			["retrying", "retrying in 2s"],
			["resyncing", "recovering live state"],
			["auth_failed", "live connection unauthorized"],
			["disconnected", "live connection disconnected"],
		] as const;
		for (const [state, text] of states) {
			handlers.onStatusChange?.({ state, attempt: 1, retryDelayMs: state === "retrying" ? 1_500 : undefined });
			expect(el.textContent).toContain(text);
		}

		vi.mocked(api.resync).mockRejectedValueOnce(new Error("snapshot unavailable"));
		handlers.onEnvelope({ seq: 1, key: "", event: { type: "dashboard_resync", reason: "buffer_gap" } });
		await Promise.resolve();
		await Promise.resolve();
		expect(el.textContent).toContain("retrying in 1s");
		expect(el.textContent).not.toContain("recovering live state");
		const retry = [...el.querySelectorAll("button")].find((button) => button.textContent?.includes("retry"));
		expect(retry?.textContent).toContain("recovery failed — retry");
		vi.mocked(api.resync).mockResolvedValueOnce({ fleet: { runtimes: [], diskSessions: [] }, barrierSeq: 1 });
		const callsBeforeRetry = vi.mocked(api.resync).mock.calls.length;
		retry?.click();
		await Promise.resolve();
		expect(api.resync).toHaveBeenCalledTimes(callsBeforeRetry + 1);
	});

	it("routes denied identities to the pairing denial screen without starting fleet or SSE", async () => {
		vi.mocked(api.auth).mockRejectedValueOnce(
			Object.assign(new Error('Tailscale identity "mallory@example.com" is not on the dashboard allowlist'), {
				status: 403,
				body: { needsPairing: false, identity: "mallory@example.com" },
			}),
		);
		vi.mocked(api.fleet).mockClear();
		vi.mocked(connectEvents).mockClear();
		const store = makeStore();

		await store.start();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(window.location.hash).toBe("#/pairing");
		expect(store.auth()).toMatchObject({
			needsPairing: false,
			identity: "mallory@example.com",
			error: expect.stringContaining("mallory@example.com"),
		});
		expect(api.fleet).not.toHaveBeenCalled();
		expect(connectEvents).not.toHaveBeenCalled();
	});

	it("formats token counts like the TUI footer", () => {
		expect(formatTokens(999)).toBe("999");
		expect(formatTokens(1200)).toBe("1.2k");
		expect(formatTokens(45000)).toBe("45k");
		expect(formatTokens(1_200_000)).toBe("1.2M");
		expect(formatTokens(12_000_000)).toBe("12M");
	});

	it("formats above, below, and stable TPS summaries like the TUI footer", () => {
		expect(formatPerformanceIndicator(performanceSummary())).toBe("~42 tok/s [100] · 10% ↑ median [200]");
		expect(
			formatPerformanceIndicator(performanceSummary({ delta: { direction: "below", percentDelta: -9.6 } })),
		).toBe("~42 tok/s [100] · 10% ↓ median [200]");
		expect(formatPerformanceIndicator(performanceSummary({ delta: { direction: "stable", percentDelta: 99 } }))).toBe(
			"~42 tok/s [100] · 0% → median [200]",
		);
	});

	it("applies the TUI sample gates to TPS summaries", () => {
		expect(formatPerformanceIndicator(performanceSummary({ rolling: { count: 2 } }))).toBeUndefined();
		expect(formatPerformanceIndicator(undefined)).toBeUndefined();
		expect(formatPerformanceIndicator(performanceSummary({ delta: { recentCount: 2 } }))).toBe("~42 tok/s [100]");
		expect(formatPerformanceIndicator(performanceSummary({ delta: { baselineCount: 2 } }))).toBe("~42 tok/s [100]");
	});

	it("selects only the active model's shared TPS summary", () => {
		const performance: PerformanceStatsDto = { models: [performanceSummary()] };
		expect(performanceIndicatorForModel(performance, { provider: "test", id: "test-model" })).toBe(
			"~42 tok/s [100] · 10% ↑ median [200]",
		);
		expect(performanceIndicatorForModel(performance, { provider: "test", id: "other-model" })).toBeUndefined();
		expect(performanceIndicatorForModel(undefined, { provider: "test", id: "test-model" })).toBeUndefined();
		expect(performanceIndicatorForModel(performance, undefined)).toBeUndefined();
	});

	it("transcript render item wrappers stay stable for unchanged rows", () => {
		const entries: Parameters<typeof transcriptRenderItems>[0] = [
			{ kind: "user", text: "first prompt" },
			{ kind: "assistant", blocks: [{ kind: "text", text: "I'll inspect" }], streaming: true },
			{
				kind: "tool",
				toolCallId: "t1",
				toolName: "read",
				args: { path: "/x" },
				status: "done",
				resultText: "body",
				startedAt: Date.now(),
			},
			{ kind: "user", text: "second prompt" },
			{ kind: "assistant", blocks: [{ kind: "text", text: "working" }], streaming: true },
		];
		const firstItems = transcriptRenderItems(entries);

		entries.push({
			kind: "tool",
			toolCallId: "t2",
			toolName: "bash",
			args: { command: "pwd" },
			status: "running",
			resultText: "",
			startedAt: Date.now(),
		});
		const nextItems = transcriptRenderItems(entries, firstItems);

		expect(nextItems).toHaveLength(firstItems.length);
		expect(nextItems[0]).toBe(firstItems[0]);
		expect(nextItems[1]).toBe(firstItems[1]);
		expect(nextItems[2]).toBe(firstItems[2]);
		// Appending a tool to the ACTIVE assistant turn must keep the turn item —
		// and therefore its rendered wrapper DOM — stable. Recreating the wrapper
		// tears down and re-renders the assistant markdown, a reflow that lowers
		// scrollTop at the assistant→tool boundary.
		expect(nextItems[3]).toBe(firstItems[3]);
		const turn = nextItems[3] as Extract<TranscriptRenderItem, { kind: "assistant-turn" }>;
		expect(turn.kind).toBe("assistant-turn");
		expect(turn.entries()).toEqual([entries[4], entries[5]]);
	});

	it("appending a tool keeps the rendered assistant-turn DOM node stable (no destroy/recreate reflow)", async () => {
		const assistant = {
			kind: "assistant" as const,
			blocks: [{ kind: "text" as const, text: "long analysis" }],
			streaming: false,
		};
		const [entries, setEntries] = createSignal<Parameters<typeof transcriptRenderItems>[0]>([assistant]);
		const el = mount(() => <Transcript entries={entries()} />);
		const turnBefore = el.querySelector('[data-testid="assistant-turn"]');
		expect(turnBefore).not.toBeNull();
		const markdownBefore = turnBefore?.querySelector(".entry-body");

		setEntries([
			assistant,
			{
				kind: "tool",
				toolCallId: "t-append",
				toolName: "bash",
				args: { command: "pwd" },
				status: "running",
				resultText: "",
				startedAt: Date.now(),
			},
		]);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const turnAfter = el.querySelector('[data-testid="assistant-turn"]');
		// SAME DOM nodes — the wrapper and the already-rendered assistant markdown
		// were not torn down when the tool card was appended.
		expect(turnAfter).toBe(turnBefore);
		expect(turnAfter?.querySelector(".entry-body")).toBe(markdownBefore);
		// …and the tool card actually rendered inside the same wrapper.
		expect(turnAfter?.querySelector(".tool")).not.toBeNull();
	});

	it("tool card bodies mount lazily and running tools stay mounted", () => {
		const doneTool: ToolEntry = {
			kind: "tool",
			toolCallId: "search-done",
			toolName: "web_search",
			args: { query: "solid details lazy body" },
			status: "done",
			resultText: "finished result body",
			startedAt: Date.now(),
		};
		const runningTool: ToolEntry = {
			kind: "tool",
			toolCallId: "search-running",
			toolName: "web_search",
			args: { query: "streaming" },
			status: "running",
			resultText: "partial result body",
			startedAt: Date.now(),
		};
		const el = mount(() => <Transcript entries={[doneTool, runningTool]} />);
		const tools = el.querySelectorAll("details.tool") as NodeListOf<HTMLDetailsElement>;

		expect(tools[0]?.open).toBe(false);
		expect(tools[0]?.querySelector(".tool-result")).toBeNull();
		expect(tools[1]?.open).toBe(true);
		expect(tools[1]?.querySelector(".tool-result")?.textContent).toContain("partial result body");

		setDetailsOpen(tools[0]!, true);
		expect(tools[0]?.querySelector(".tool-result")?.textContent).toContain("finished result body");

		setDetailsOpen(tools[0]!, false);
		expect(tools[0]?.querySelector(".tool-result")).toBeNull();
	});

	it("keeps running non-auto-open tool cards open when the user tries to close them", () => {
		const runningTool: ToolEntry = {
			kind: "tool",
			toolCallId: "search-running-lock",
			toolName: "web_search",
			args: { query: "streaming" },
			status: "running",
			resultText: "partial result body",
			startedAt: Date.now(),
		};
		const el = mount(() => <Transcript entries={[runningTool]} />);
		const tool = el.querySelector("details.tool") as HTMLDetailsElement;

		expect(tool.open).toBe(true);
		setDetailsOpen(tool, false);

		expect(tool.open).toBe(true);
		expect(tool.querySelector(".tool-result")?.textContent).toContain("partial result body");
	});

	it("collapses a running non-auto-open tool back to its completed default", async () => {
		const [entries, setEntries] = createStore<ToolEntry[]>([
			{
				kind: "tool",
				toolCallId: "search-running-done",
				toolName: "web_search",
				args: { query: "streaming" },
				status: "running",
				resultText: "partial result body",
				startedAt: Date.now(),
			},
		]);
		const el = mount(() => <Transcript entries={entries} />);
		const tool = el.querySelector("details.tool") as HTMLDetailsElement;
		expect(tool.open).toBe(true);

		setEntries(0, "status", "done");
		setEntries(0, "resultText", "finished result body");
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(tool.open).toBe(false);
		expect(tool.querySelector(".tool-result")).toBeNull();
	});

	it("preserves a user's open choice for a completed non-auto-open tool across entry updates", async () => {
		const [entries, setEntries] = createStore<ToolEntry[]>([
			{
				kind: "tool",
				toolCallId: "search-user-open",
				toolName: "web_search",
				args: { query: "done" },
				status: "done",
				resultText: "initial result body",
				startedAt: Date.now(),
			},
		]);
		const el = mount(() => <Transcript entries={entries} />);
		const tool = el.querySelector("details.tool") as HTMLDetailsElement;
		expect(tool.open).toBe(false);

		setDetailsOpen(tool, true);
		expect(tool.open).toBe(true);
		setEntries(0, "resultText", "updated result body");
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(tool.open).toBe(true);
		expect(tool.querySelector(".tool-result")?.textContent).toContain("updated result body");
	});

	it("transcript windows long histories with a show-earlier affordance", () => {
		const longEntries: TranscriptEntry[] = Array.from({ length: TRANSCRIPT_WINDOW_SIZE + 1 }, (_, index) => ({
			kind: "user",
			text: `entry-${index.toString().padStart(3, "0")}`,
		}));
		const longEl = mount(() => <Transcript entries={longEntries} />);

		expect(longEl.querySelectorAll(".entry.user")).toHaveLength(TRANSCRIPT_WINDOW_SIZE);
		expect(longEl.textContent).not.toContain("entry-000");
		expect(longEl.textContent).toContain(`entry-${TRANSCRIPT_WINDOW_SIZE.toString().padStart(3, "0")}`);
		const showEarlier = longEl.querySelector(".transcript-window-control button") as HTMLButtonElement;
		expect(showEarlier?.textContent).toContain("show earlier");

		showEarlier.click();
		expect(longEl.querySelectorAll(".entry.user")).toHaveLength(TRANSCRIPT_WINDOW_SIZE + 1);
		expect(longEl.textContent).toContain("entry-000");
		expect(longEl.querySelector(".transcript-window-control button")).toBeNull();

		const shortEntries: TranscriptEntry[] = Array.from({ length: TRANSCRIPT_WINDOW_SIZE }, (_, index) => ({
			kind: "user",
			text: `short-${index.toString().padStart(3, "0")}`,
		}));
		const shortEl = mount(() => <Transcript entries={shortEntries} />);
		expect(shortEl.querySelectorAll(".entry.user")).toHaveLength(TRANSCRIPT_WINDOW_SIZE);
		expect(shortEl.querySelector(".transcript-window-control button")).toBeNull();
	});

	it("throttles streaming assistant markdown and flushes the final complete text", async () => {
		vi.useFakeTimers();
		const parseSpy = vi.spyOn(marked, "parse");
		const [entries, setEntries] = createStore<TranscriptEntry[]>([
			{ kind: "assistant", blocks: [{ kind: "text", text: "start" }], streaming: true },
		]);
		const el = mount(() => <Transcript entries={entries} />);
		const afterMountCalls = parseSpy.mock.calls.length;

		setEntries(0, "blocks", 0, "text", "start **one**");
		setEntries(0, "blocks", 0, "text", "start **two**");
		setEntries(0, "blocks", 0, "text", "start **three**");
		expect(parseSpy.mock.calls.length).toBe(afterMountCalls);

		await vi.advanceTimersByTimeAsync(149);
		expect(parseSpy.mock.calls.length).toBe(afterMountCalls);
		await vi.advanceTimersByTimeAsync(1);
		expect(parseSpy.mock.calls.length).toBe(afterMountCalls + 1);
		expect(el.querySelector("strong")?.textContent).toBe("three");

		setEntries(0, "blocks", 0, "text", "final **complete** text");
		setEntries(0, "streaming", false);
		expect(parseSpy.mock.calls.length).toBe(afterMountCalls + 2);
		expect(el.querySelector("strong")?.textContent).toBe("complete");
		expect(el.textContent).toContain("final complete text");
	});

	it("truncates oversized tool results until the user opts into full output", () => {
		const fullText = `START-${"x".repeat(205 * 1024)}-TAIL`;
		const read: ToolEntry = {
			kind: "tool",
			toolCallId: "read-big",
			toolName: "read",
			args: { path: "/tmp/big.txt" },
			status: "done",
			resultText: fullText,
			startedAt: Date.now(),
		};
		const el = mount(() => <Transcript entries={[read]} />);

		expect(el.querySelector(".tool-output-truncated")?.textContent).toContain("output truncated");
		expect(el.textContent).toContain("-TAIL");
		expect(el.textContent).not.toContain("START-");

		(el.querySelector(".tool-output-truncated button") as HTMLButtonElement).click();
		expect(el.textContent).toContain("START-");
		expect(el.querySelector(".tool-output-truncated")).toBeNull();
	});

	it("transcript groups assistant turns with following tool cards", () => {
		const el = mount(() => (
			<Transcript
				entries={[
					{ kind: "assistant", blocks: [{ kind: "text", text: "I'll inspect" }], streaming: false },
					{
						kind: "tool",
						toolCallId: "t1",
						toolName: "read",
						args: { path: "/x" },
						status: "done",
						resultText: "body",
						startedAt: Date.now(),
					},
					{ kind: "user", text: "thanks" },
				]}
			/>
		));

		const turns = el.querySelectorAll(".assistant-turn");
		expect(turns).toHaveLength(1);
		expect(turns[0]?.querySelector(".entry.assistant")?.textContent).toContain("I'll inspect");
		expect(turns[0]?.querySelector("details.tool")?.textContent).toContain("read");
		expect(turns[0]?.textContent).not.toContain("thanks");
	});

	it("renders assistant markdown and strips unsafe HTML", () => {
		const htmlComment = ["<", "!--", "provider separator", "--", ">"].join("");
		const el = mount(() => (
			<Transcript
				entries={[
					{
						kind: "assistant",
						blocks: [
							{
								kind: "text",
								text: `**bold**\n\n${htmlComment}\n\nvisible after comment\n\n\`\`\`ts\nconst x = 1;\n\`\`\`\n\n<script>window.evil = true</script>`,
							},
						],
						streaming: false,
					},
				]}
			/>
		));

		expect(el.querySelector("strong")?.textContent).toBe("bold");
		expect(el.textContent).toContain("visible after comment");
		expect(el.querySelector("pre code")?.textContent).toContain("const x = 1");
		expect(el.querySelector("script")).toBeNull();
		expect(el.textContent).not.toContain(htmlComment);
	});

	it("renders background-agent results as collapsed markdown cards, not user messages", () => {
		const el = mount(() => (
			<Transcript
				entries={[
					{
						kind: "agent-result",
						header: "Background agent bg1 (Explore) completed.",
						text: "**complete**",
						raw: "raw",
					},
				]}
			/>
		));

		const card = el.querySelector(".agent-result-card");
		const details = card?.querySelector("details") as HTMLDetailsElement | null;
		expect(card?.textContent).toContain("background agent result");
		expect(card?.textContent).toContain("Background agent bg1 (Explore) completed.");
		expect(card?.querySelector("strong")?.textContent).toBe("complete");
		expect(details?.open).toBe(false);
		expect(card?.textContent).not.toContain("you");
	});

	it("renders provider failures inline while omitting finalized whitespace-only thinking", () => {
		const el = mount(() => (
			<Transcript
				entries={[
					{
						kind: "assistant",
						blocks: [
							{ kind: "thinking", text: "  \n\t" },
							{ kind: "text", text: "partial answer" },
						],
						streaming: false,
						stopReason: "error",
						errorMessage: "provider rejected request",
					},
				]}
			/>
		));

		expect(el.textContent).toContain("partial answer");
		expect(el.querySelector(".assistant-error")?.textContent).toBe("Error: provider rejected request");
		expect(el.querySelector("details.thinking")).toBeNull();
	});

	it("keeps nonblank partial thinking alongside an inline provider failure", () => {
		const el = mount(() => (
			<Transcript
				entries={[
					{
						kind: "assistant",
						blocks: [{ kind: "thinking", text: "useful partial reasoning" }],
						streaming: false,
						stopReason: "error",
						errorMessage: "network error",
					},
				]}
			/>
		));

		expect(el.querySelector("details.thinking")?.textContent).toContain("useful partial reasoning");
		expect(el.querySelector(".assistant-error")?.textContent).toBe("Error: network error");
	});

	it("leaves active empty thinking placeholders visible while streaming", () => {
		const el = mount(() => (
			<Transcript
				entries={[
					{
						kind: "assistant",
						blocks: [{ kind: "thinking", text: "" }],
						streaming: true,
					},
				]}
			/>
		));

		expect(el.querySelector("details.thinking")).not.toBeNull();
	});

	it("transcript honors the always-expand-thinking browser preference", () => {
		setExpandThinking(true);
		const el = mount(() => (
			<Transcript
				entries={[{ kind: "assistant", blocks: [{ kind: "thinking", text: "ponder" }], streaming: false }]}
			/>
		));

		expect((el.querySelector("details.thinking") as HTMLDetailsElement | null)?.open).toBe(true);
	});

	it("transcript renders thinking markdown and hides HTML-comment separators", () => {
		const htmlComment = ["<", "!--", "provider separator", "--", ">"].join("");
		const thinkingBody = (text: string) =>
			mount(() => (
				<Transcript entries={[{ kind: "assistant", blocks: [{ kind: "thinking", text }], streaming: false }]} />
			)).querySelector(".thinking-body");

		const body = thinkingBody(`**Before**\n\n${htmlComment}\n\nafter`);
		expect(body?.querySelector("strong")?.textContent).toBe("Before");
		expect(body?.textContent).not.toContain(htmlComment);
		// The hidden separator must not add a gap (`.thinking-body` is pre-wrap, so
		// stray newlines between blocks would show): the two halves render as two
		// paragraphs, exactly like the same thinking text with no separator.
		expect([...(body?.querySelectorAll("p") ?? [])].map((p) => p.textContent)).toEqual(["Before", "after"]);
		expect(body?.innerHTML).toBe(thinkingBody("**Before**\n\nafter")?.innerHTML);
	});

	it("settings toggles the browser-local expand-thinking preference", async () => {
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const checkbox = el.querySelector("#pref-expand-thinking") as HTMLInputElement | null;
		expect(checkbox).not.toBeNull();
		expect(window.localStorage.getItem("dreb.dashboard.expandThinking")).toBeNull();

		checkbox!.click();

		expect(window.localStorage.getItem("dreb.dashboard.expandThinking")).toBe("true");
		expect(checkbox!.checked).toBe(true);
	});

	it("settings persists the browser-local image display mode separately from model-input settings", async () => {
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const select = el.querySelector("#pref-image-display-mode") as HTMLSelectElement;
		expect(select.value).toBe("previews");
		select.value = "originals";
		select.dispatchEvent(new Event("change", { bubbles: true }));
		expect(window.localStorage.getItem("dreb.dashboard.imageDisplayMode")).toBe("originals");
		expect(el.textContent).toContain("informed network-data opt-in");
	});

	describe("settings appearance (theme gallery)", () => {
		// The appearance state is a module-level singleton driven by localStorage,
		// so reset both storage and the signals/DOM between cases.
		function resetAppearance() {
			window.localStorage.removeItem(THEME_STORAGE_KEY);
			window.localStorage.removeItem(COLOR_MODE_STORAGE_KEY);
			window.localStorage.removeItem(FONT_STORAGE_KEY);
			__resetAppearanceForTests();
			reloadAppearance(); // re-reads (now-empty) storage → removes the <html> attrs
		}

		function fontTrigger(el: HTMLElement): HTMLButtonElement {
			return el.querySelector<HTMLButtonElement>('#pref-font[role="combobox"]')!;
		}

		function currentFont(el: HTMLElement): string | null {
			return fontTrigger(el).getAttribute("data-font-value");
		}

		function openFontPicker(el: HTMLElement): HTMLElement {
			const trigger = fontTrigger(el);
			if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
			return el.querySelector<HTMLElement>('[role="listbox"][aria-label="font choices"]')!;
		}

		function selectFont(el: HTMLElement, id: FontId): void {
			const popup = openFontPicker(el);
			popup.querySelector<HTMLButtonElement>(`[data-font-option="${id}"]`)!.click();
			expect(currentFont(el)).toBe(id);
			expect(fontTrigger(el).getAttribute("aria-expanded")).toBe("false");
		}

		beforeEach(resetAppearance);
		afterEach(resetAppearance);

		it("renders appearance selectors and theme cards even when settings fails to load", async () => {
			// The appearance controls live in the dashboard section, OUTSIDE the
			// server-settings <Show> boundary — so a rejected api.settings() must not
			// hide them.
			vi.mocked(api.settings).mockRejectedValue(new Error("settings unavailable"));
			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));

			expect(el.querySelector("#pref-color-mode")).not.toBeNull();
			expect(fontTrigger(el).getAttribute("aria-label")).toBe("font");
			const popup = openFontPicker(el);
			const options = Array.from(popup.querySelectorAll('[role="option"][data-font-option]'));
			expect(options).toHaveLength(37);
			expect(
				options.map((option) => [option.getAttribute("data-font-option"), option.getAttribute("aria-label")]),
			).toEqual(FONTS.map(({ id, label }) => [id, label]));
			expect(el.querySelectorAll("[data-theme-card]").length).toBe(8);
			expect(el.querySelector('[data-theme-card="default"]')).not.toBeNull();
			expect(el.querySelector('[data-theme-card="gruvbox"]')).not.toBeNull();
			expect(el.querySelector('[data-theme-card="qud"]')).not.toBeNull();
			expect(el.querySelector('[data-theme-card="vangogh"]')).not.toBeNull();
			expect(el.querySelector('[data-theme-card="okabe"]')).not.toBeNull();
			expect(el.querySelector('[data-theme-card="tol"]')).not.toBeNull();
		});

		it("every rendered card carries a data-theme matching its catalog id", async () => {
			// The gallery's scoped-preview contract requires data-theme on each card
			// so themes.css resolves that theme's palette locally, independent of :root.
			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));

			const cards = Array.from(el.querySelectorAll("[data-theme-card]"));
			expect(cards.length).toBe(8);
			for (const card of cards) {
				const cardId = card.getAttribute("data-theme-card");
				expect(card.getAttribute("data-theme"), `card ${cardId} must have data-theme`).toBe(cardId);
			}
		});

		it("restores the selected theme, color mode, and font", async () => {
			window.localStorage.setItem(THEME_STORAGE_KEY, "solarized");
			window.localStorage.setItem(COLOR_MODE_STORAGE_KEY, "dark");
			window.localStorage.setItem(FONT_STORAGE_KEY, "opendyslexic");
			reloadAppearance();
			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));

			const card = el.querySelector('[data-theme-card="solarized"]') as HTMLButtonElement;
			expect(card.classList.contains("active")).toBe(true);
			expect(card.getAttribute("aria-pressed")).toBe("true");
			const select = el.querySelector("#pref-color-mode") as HTMLSelectElement;
			expect(select.value).toBe("dark");
			expect(currentFont(el)).toBe("opendyslexic");
			expect(document.documentElement.getAttribute("data-font")).toBe("opendyslexic");
		});

		it("clicking a non-default card sets the documentElement theme attribute and persists it", async () => {
			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(document.documentElement.getAttribute("data-theme")).toBeNull();

			const card = el.querySelector('[data-theme-card="gruvbox"]') as HTMLButtonElement;
			card.click();

			expect(document.documentElement.getAttribute("data-theme")).toBe("gruvbox");
			expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("gruvbox");
			expect(card.classList.contains("active")).toBe(true);
		});

		it("selecting the default theme clears the attribute and storage key", async () => {
			window.localStorage.setItem(THEME_STORAGE_KEY, "dim");
			reloadAppearance();
			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(document.documentElement.getAttribute("data-theme")).toBe("dim");

			const defaultCard = el.querySelector('[data-theme-card="default"]') as HTMLButtonElement;
			defaultCard.click();

			expect(document.documentElement.getAttribute("data-theme")).toBeNull();
			expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
		});

		it("selecting system color mode clears the color-mode attribute and key", async () => {
			window.localStorage.setItem(COLOR_MODE_STORAGE_KEY, "dark");
			reloadAppearance();
			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(document.documentElement.getAttribute("data-color-mode")).toBe("dark");

			const select = el.querySelector("#pref-color-mode") as HTMLSelectElement;
			select.value = "system";
			select.dispatchEvent(new Event("change", { bubbles: true }));

			expect(document.documentElement.getAttribute("data-color-mode")).toBeNull();
			expect(window.localStorage.getItem(COLOR_MODE_STORAGE_KEY)).toBeNull();
		});

		it("selects an explicit font independently and clears it with Theme default", async () => {
			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));

			selectFont(el, "opendyslexic");
			expect(document.documentElement.getAttribute("data-font")).toBe("opendyslexic");
			expect(window.localStorage.getItem(FONT_STORAGE_KEY)).toBe("opendyslexic");

			selectFont(el, "jetbrains-mono");
			expect(document.documentElement.getAttribute("data-font")).toBe("jetbrains-mono");
			expect(window.localStorage.getItem(FONT_STORAGE_KEY)).toBe("jetbrains-mono");

			const gruvbox = el.querySelector('[data-theme-card="gruvbox"]') as HTMLButtonElement;
			gruvbox.click();
			expect(document.documentElement.getAttribute("data-theme")).toBe("gruvbox");
			expect(document.documentElement.getAttribute("data-font")).toBe("jetbrains-mono");

			selectFont(el, "theme");
			expect(document.documentElement.getAttribute("data-font")).toBeNull();
			expect(window.localStorage.getItem(FONT_STORAGE_KEY)).toBeNull();
		});

		it("reflects a forced color mode onto every preview card's data-color-mode", async () => {
			// Each card carries data-color-mode so its scoped preview renders the
			// SELECTED variant (via themes.css), independent of the active :root.
			window.localStorage.setItem(COLOR_MODE_STORAGE_KEY, "dark");
			reloadAppearance();
			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));

			const cards = Array.from(el.querySelectorAll("[data-theme-card]"));
			expect(cards.length).toBe(8);
			for (const card of cards) {
				expect(card.getAttribute("data-color-mode")).toBe("dark");
			}
		});

		it("omits data-color-mode on preview cards in system mode", async () => {
			// system is the default (no stored key), so previews follow the OS and
			// must NOT carry data-color-mode.
			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));

			const cards = Array.from(el.querySelectorAll("[data-theme-card]"));
			expect(cards.length).toBe(8);
			for (const card of cards) {
				expect(card.hasAttribute("data-color-mode")).toBe(false);
			}
		});

		it("updates preview cards' data-color-mode reactively when the mode changes", async () => {
			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));

			const select = el.querySelector("#pref-color-mode") as HTMLSelectElement;
			select.value = "light";
			select.dispatchEvent(new Event("change", { bubbles: true }));
			for (const card of Array.from(el.querySelectorAll("[data-theme-card]"))) {
				expect(card.getAttribute("data-color-mode")).toBe("light");
			}

			select.value = "system";
			select.dispatchEvent(new Event("change", { bubbles: true }));
			for (const card of Array.from(el.querySelectorAll("[data-theme-card]"))) {
				expect(card.hasAttribute("data-color-mode")).toBe(false);
			}
		});

		it("uses IBM for theme-default previews and reflects explicit fonts reactively", async () => {
			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));

			const cards = Array.from(el.querySelectorAll("[data-theme-card]"));
			for (const card of cards) expect(card.getAttribute("data-font")).toBe("ibm-plex-mono");

			selectFont(el, "jetbrains-mono");
			for (const card of cards) expect(card.getAttribute("data-font")).toBe("jetbrains-mono");

			selectFont(el, "opendyslexic");
			for (const card of cards) expect(card.getAttribute("data-font")).toBe("opendyslexic");

			selectFont(el, "ibm-plex-mono");
			for (const card of cards) expect(card.getAttribute("data-font")).toBe("ibm-plex-mono");
		});

		it("documents that the dashboard appearance is independent of the TUI theme", async () => {
			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(el.textContent).toContain("independent of the TUI");
		});
	});

	it("settings requests browser notification permission from the dashboard toggle", async () => {
		const fakeNotification = Object.assign(function Notification() {}, {
			permission: "default" as NotificationPermission,
			requestPermission: vi.fn(async () => {
				fakeNotification.permission = "granted";
				return "granted" as NotificationPermission;
			}),
		});
		vi.stubGlobal("Notification", fakeNotification);
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const notifications = el.querySelector("#pref-notifications") as HTMLInputElement;

		notifications.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(fakeNotification.requestPermission).toHaveBeenCalled();
		expect(notifications.checked).toBe(true);
	});

	describe("settings iOS notification permission detection (#pref-notifications)", () => {
		// Restore the navigator/matchMedia mocks between cases — jsdom defines
		// userAgent as a prototype getter, so we shadow it with an own data
		// property (configurable so afterEach can delete it). The shared file
		// afterEach already unstubAllGlobals()s Notification and deletes
		// window.matchMedia, but our own navigator props need restoring here.
		const restore: Array<() => void> = [];

		afterEach(() => {
			for (const fn of restore.splice(0)) fn();
		});

		function stubAgent(value: string) {
			const nav = window.navigator;
			Object.defineProperty(nav, "userAgent", { configurable: true, value });
			restore.push(() => {
				delete (nav as { userAgent?: string }).userAgent;
			});
		}

		function stubStandalone(value: boolean) {
			const nav = window.navigator as { standalone?: boolean };
			Object.defineProperty(nav, "standalone", { configurable: true, value });
			restore.push(() => {
				delete nav.standalone;
			});
		}

		function stubMatchMedia(matches: boolean) {
			Object.defineProperty(window, "matchMedia", {
				configurable: true,
				value: vi.fn((query: string) => ({
					matches,
					media: query,
					onchange: null,
					addListener: vi.fn(),
					removeListener: vi.fn(),
					addEventListener: vi.fn(),
					removeEventListener: vi.fn(),
					dispatchEvent: vi.fn(),
				})),
			});
			restore.push(() => {
				Reflect.deleteProperty(window, "matchMedia");
			});
		}

		it("shows the install-prerequisite hint and disables the toggle on un-installed iOS Safari (no Notification API)", async () => {
			vi.stubGlobal("Notification", undefined);
			stubAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 16_4 like Mac OS X)");
			stubStandalone(false);
			stubMatchMedia(false);

			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));

			const checkbox = el.querySelector("#pref-notifications") as HTMLInputElement;
			expect(checkbox.disabled).toBe(true);
			expect(el.textContent).toContain("iOS notifications need the installed PWA");
			expect(el.textContent).not.toContain("browser notifications are unavailable in this environment");
		});

		it("treats an installed iOS PWA with the Notification API as normal (not ios-install)", async () => {
			const fakeNotification = Object.assign(function Notification() {}, {
				permission: "default" as NotificationPermission,
				requestPermission: vi.fn(async () => "default" as NotificationPermission),
			});
			vi.stubGlobal("Notification", fakeNotification);
			stubAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 16_4 like Mac OS X)");
			stubStandalone(true);
			// display-mode: standalone also matches for an installed PWA; either
			// signal is sufficient — exercise the standalone===true branch here.

			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));

			const checkbox = el.querySelector("#pref-notifications") as HTMLInputElement;
			expect(checkbox.disabled).toBe(false);
			expect(el.textContent).not.toContain("iOS notifications need the installed PWA");
			expect(el.textContent).not.toContain("browser notifications are unavailable in this environment");
			// default permission → the normal grant hint shows the enable copy.
			expect(el.textContent).toContain("show a notification when the tab needs input");
		});

		it("disables the toggle and shows the blocked hint when permission is denied", async () => {
			const fakeNotification = Object.assign(function Notification() {}, {
				permission: "denied" as NotificationPermission,
				requestPermission: vi.fn(async () => "denied" as NotificationPermission),
			});
			vi.stubGlobal("Notification", fakeNotification);
			stubAgent("Mozilla/5.0 (X11; Linux x86_64)");

			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));

			const checkbox = el.querySelector("#pref-notifications") as HTMLInputElement;
			expect(checkbox.disabled).toBe(true);
			expect(el.textContent).toContain("blocked by browser settings");
		});

		it("shows the unsupported hint and disables the toggle on a non-iOS browser with no Notification API", async () => {
			// A non-iOS browser/WebView exposing no Notification API (e.g. an
			// embedded WebView, or a privacy mode that strips it) lands in the
			// "unsupported" branch — distinct from "ios-install" (the user can't
			// fix it by installing). The toggle must be disabled and the hint must
			// explain notifications are unavailable, not offer the install path.
			vi.stubGlobal("Notification", undefined);
			stubAgent("Mozilla/5.0 (X11; Linux x86_64)");
			stubStandalone(false);
			stubMatchMedia(false);

			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));

			const checkbox = el.querySelector("#pref-notifications") as HTMLInputElement;
			expect(checkbox.disabled).toBe(true);
			expect(el.textContent).toContain("browser notifications are unavailable in this environment");
			expect(el.textContent).not.toContain("iOS notifications need the installed PWA");
		});

		it("shows the HTTPS hint (not the install hint) on an insecure context with no Notification API", async () => {
			// `--remote` without `--https` serves plain HTTP over the tailnet — an
			// insecure context where the Notification API is absent entirely.
			// Installing the PWA cannot fix an insecure origin, so the hint must
			// point at HTTPS, not at Add to Home Screen — even on iOS.
			vi.stubGlobal("Notification", undefined);
			stubAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 16_4 like Mac OS X)");
			stubStandalone(false);
			stubMatchMedia(false);
			Object.defineProperty(window, "isSecureContext", { configurable: true, value: false });
			restore.push(() => {
				Reflect.deleteProperty(window, "isSecureContext");
			});

			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));

			const checkbox = el.querySelector("#pref-notifications") as HTMLInputElement;
			expect(checkbox.disabled).toBe(true);
			expect(el.textContent).toContain("not a secure context");
			expect(el.textContent).not.toContain("iOS notifications need the installed PWA");
		});

		it("does not crash when window.matchMedia is undefined (optional chaining guards .matches)", async () => {
			// The display-mode probe is `window.matchMedia?.("…")?.matches`. If
			// matchMedia is absent (old/embedded browsers) the access must
			// short-circuit to undefined, not throw TypeError. Mount SettingsScreen
			// with no matchMedia and a Notification API absent on a non-iOS UA so
			// the standalone probe runs; the screen must render the unsupported
			// hint rather than crashing to a blank view.
			vi.stubGlobal("Notification", undefined);
			stubAgent("Mozilla/5.0 (X11; Linux x86_64)");
			// Ensure matchMedia is truly absent (some jsdom configs stub it).
			Reflect.deleteProperty(window, "matchMedia");

			const store = makeStore();
			const el = mount(() => <SettingsScreen store={store} />);
			await new Promise((resolve) => setTimeout(resolve, 10));

			const checkbox = el.querySelector("#pref-notifications") as HTMLInputElement;
			expect(checkbox).not.toBeNull();
			expect(checkbox.disabled).toBe(true);
			expect(el.textContent).toContain("browser notifications are unavailable in this environment");
		});
	});

	it("settings edits only the future-pairing lifetime and shows recorded device expiry", async () => {
		vi.mocked(api.pairingSettings).mockResolvedValueOnce({ pairingTtlDays: 180 });
		vi.mocked(api.savePairingSettings).mockClear();
		vi.mocked(api.devices).mockResolvedValueOnce({
			devices: [
				{
					id: "device-1",
					identity: "alice@example.com",
					device: "phone",
					createdAt: "2030-01-01T00:00:00.000Z",
					expiresAt: "2030-07-01T00:00:00.000Z",
				},
			],
		});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		const input = el.querySelector("#pairing-ttl-days") as HTMLInputElement;
		expect(input.value).toBe("180");
		expect(el.textContent).toContain("applies only to devices paired after saving");
		expect(el.textContent).toContain("expires 2030-07-01");

		input.value = "90";
		input.dispatchEvent(new Event("input", { bubbles: true }));
		const save = input.parentElement?.querySelector("button") as HTMLButtonElement;
		save.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.savePairingSettings).toHaveBeenCalledWith(90);
		expect(el.textContent).toContain("new pairing lifetime saved");
	});

	it("settings disables the save control while the pairing lifetime is being persisted", async () => {
		let resolveSave!: (value: { pairingTtlDays: number }) => void;
		const pendingSave = new Promise<{ pairingTtlDays: number }>((resolve) => {
			resolveSave = resolve;
		});
		vi.mocked(api.savePairingSettings).mockReturnValueOnce(pendingSave);
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const input = el.querySelector("#pairing-ttl-days") as HTMLInputElement;
		input.value = "90";
		input.dispatchEvent(new Event("input", { bubbles: true }));
		const save = input.parentElement?.querySelector("button") as HTMLButtonElement;

		save.click();
		await Promise.resolve();
		expect(save.disabled).toBe(true);
		expect(save.textContent).toBe("saving…");

		resolveSave({ pairingTtlDays: 90 });
		await pendingSave;
		await Promise.resolve();
		expect(save.disabled).toBe(false);
		expect(save.textContent).toBe("save");
	});

	it("settings rejects an invalid pairing lifetime before sending it", async () => {
		vi.mocked(api.savePairingSettings).mockClear();
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const input = el.querySelector("#pairing-ttl-days") as HTMLInputElement;
		input.value = "1.5";
		input.dispatchEvent(new Event("input", { bubbles: true }));
		(input.parentElement?.querySelector("button") as HTMLButtonElement).click();
		await Promise.resolve();
		expect(api.savePairingSettings).not.toHaveBeenCalled();
		expect(el.textContent).toContain("whole number from 1 through 3650 days");
	});

	it("settings surfaces pairing lifetime save failures", async () => {
		vi.mocked(api.savePairingSettings).mockRejectedValueOnce(new Error("pairing settings write failed"));
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const input = el.querySelector("#pairing-ttl-days") as HTMLInputElement;
		input.value = "30";
		input.dispatchEvent(new Event("input", { bubbles: true }));
		(input.parentElement?.querySelector("button") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(el.textContent).toContain("pairing settings write failed");
	});

	it("settings refreshes pairing code and unpairs devices", async () => {
		vi.mocked(api.pairingCode).mockResolvedValue({ enabled: true, code: "123456", expiresInMs: 30_000 });
		vi.mocked(api.devices).mockClear();
		vi.mocked(api.devices).mockResolvedValue({
			devices: [
				{
					id: "device-1",
					identity: "alice@example.com",
					device: "phone",
					createdAt: new Date().toISOString(),
					expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
				},
			],
		});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.pairingCode).toHaveBeenCalled();
		expect(el.textContent).toContain("123456");
		const unpair = [...el.querySelectorAll(".device-row .btn-danger")].find(
			(button) => button.textContent === "unpair",
		) as HTMLButtonElement;
		unpair.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.unpair).toHaveBeenCalledWith("device-1");
		expect(api.devices).toHaveBeenCalledTimes(2);
	});

	it("settings restart control confirms before calling the API", async () => {
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const restart = [...el.querySelectorAll("button")].find(
			(button) => button.textContent === "restart",
		) as HTMLButtonElement;
		restart.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.restartServer).not.toHaveBeenCalled();
		const confirm = [...el.querySelectorAll(".modal .btn-danger")].at(-1) as HTMLButtonElement;
		confirm.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.restartServer).toHaveBeenCalled();
	});

	it("settings default-model picker saves provider and model", async () => {
		vi.mocked(api.settingsModels).mockResolvedValue({
			models: [
				{ provider: "anthropic", id: "claude-test", name: "Claude Test", contextWindow: 200000, reasoning: true },
			],
		});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		(el.querySelector(".model-picker-button") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(el.querySelector(".modal")?.classList.contains("model-picker-modal")).toBe(true);
		expect(el.querySelector(".model-provider-heading")?.textContent).toBe("anthropic");

		(el.querySelector(".model-row") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.saveSettings).toHaveBeenCalledWith({ defaultProvider: "anthropic", defaultModel: "claude-test" });
	});

	it("settings agent-model editor adds a model override", async () => {
		vi.mocked(api.agentTypes).mockResolvedValue({
			agentTypes: [{ name: "Explore", description: "Explore the codebase" }],
		});
		vi.mocked(api.settingsModels).mockResolvedValue({
			models: [
				{ provider: "github-copilot", id: "gpt-test", name: "GPT Test", contextWindow: 128000, reasoning: false },
			],
		});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		(el.querySelector(".agent-model-edit") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		const add = [...el.querySelectorAll("button")].find((button) => button.textContent?.includes("add model"));
		(add as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		(el.querySelector(".model-row") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.saveSettings).toHaveBeenCalledWith({
			agentModels: { Explore: ["github-copilot/gpt-test"] },
		});
	});

	it("settings loads agent definitions for an explicit project context", async () => {
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			fleet: () => ({
				runtimes: [],
				diskSessions: [
					{
						path: "/sessions/project.jsonl",
						id: "project",
						cwd: "/repo/project",
						name: "project",
						created: new Date().toISOString(),
						modified: new Date().toISOString(),
						messageCount: 1,
						firstMessage: "hello",
					},
				],
			}),
		};
		const el = mount(() => <SettingsScreen store={fakeStore} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const context = el.querySelector(".agent-context-row select") as HTMLSelectElement;
		context.value = "/repo/project";
		context.dispatchEvent(new Event("change", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.agentTypes).toHaveBeenCalledWith("/repo/project");
	});

	it("settings renders warnings returned from saveSettings", async () => {
		vi.mocked(api.settingsModels).mockResolvedValue({
			models: [{ provider: "test", id: "m2", name: "Model Two", contextWindow: 32000, reasoning: false }],
		});
		vi.mocked(api.saveSettings).mockResolvedValue({
			defaultProvider: "test",
			defaultModel: "m2",
			warnings: ["Project settings shadow a global agentModels entry"],
		});
		const store = makeStore();
		const el = mount(() => <SettingsScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		(el.querySelector(".model-picker-button") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		(el.querySelector(".model-row") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.querySelector(".settings-warning")?.textContent).toContain(
			"Project settings shadow a global agentModels entry",
		);
	});

	it("composer textarea auto-grows on input", () => {
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: { k1: createSessionViewState("k1") },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k1" />);
		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
		Object.defineProperty(textarea, "scrollHeight", { configurable: true, value: 144 });

		textarea.value = "line 1\nline 2\nline 3";
		textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));

		expect(textarea.style.height).toBe("144px");
		expect(textarea.style.overflowY).toBe("hidden");
	});

	it("slash command autocomplete filters and accepts without sending", async () => {
		vi.mocked(api.commands).mockResolvedValue({
			commands: [
				{ name: "skill:review", description: "Review code", source: "skill" },
				{ name: "plan", description: "Plan work", source: "prompt" },
				{ name: "skill:write", description: "Write code", source: "skill" },
			],
		});
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: { k1: createSessionViewState("k1") },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k1" />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;

		textarea.value = "/";
		textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
		expect(el.querySelector('[role="listbox"]')?.textContent).toContain("/skill:review");
		expect(el.querySelector('[role="listbox"]')?.textContent).toContain("/plan");

		textarea.value = "/rev";
		textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
		expect(el.querySelector('[role="listbox"]')?.textContent).toContain("/skill:review");
		expect(el.querySelector('[role="listbox"]')?.textContent).not.toContain("/plan");

		textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		expect(el.querySelector('[role="listbox"]')).toBeNull();
		textarea.value = "/rev";
		textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
		textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		expect(api.prompt).not.toHaveBeenCalled();
		expect(textarea.value).toBe("/skill:review ");
		expect(el.querySelector('[role="listbox"]')).toBeNull();
	});

	it("session action notices and errors render as independently dismissible banners", async () => {
		const { element, textarea } = await mountCommandComposer([
			{ name: "dream", description: "dream", source: "builtin", dashboard: true },
		]);
		vi.mocked(api.dream).mockResolvedValueOnce({ message: "dream action completed" });

		await submitComposer(textarea, "/dream");
		const notice = element.querySelector<HTMLElement>('[data-banner-key="action-notice"]');
		expect(notice?.textContent).toContain("dream action completed");
		notice?.querySelector<HTMLButtonElement>(".banner-dismiss")?.click();
		expect(element.querySelector('[data-banner-key="action-notice"]')).toBeNull();

		vi.mocked(api.dream).mockRejectedValueOnce(new Error("dream action failed"));
		await submitComposer(textarea, "/dream");
		const error = element.querySelector<HTMLElement>('[data-banner-key="action-error"]');
		expect(error?.textContent).toContain("dream action failed");
		expect(element.querySelector('[data-banner-key="action-notice"]')).toBeNull();
		error?.querySelector<HTMLButtonElement>(".banner-dismiss")?.click();
		expect(element.querySelector('[data-banner-key="action-error"]')).toBeNull();
	});

	const mappedBuiltinCases = [
		{ command: "/settings", name: "settings", expected: "settings" },
		{ command: "/scoped-models", name: "scoped-models", expected: "scoped-models" },
		{ command: "/model claude", name: "model", expected: "model" },
		{ command: "/export", name: "export", expected: "export" },
		{ command: "/import /tmp/session.jsonl", name: "import", expected: "import" },
		{ command: "/name release", name: "name", expected: "name" },
		{ command: "/session", name: "session", expected: "session" },
		{ command: "/fork", name: "fork", expected: "fork" },
		{ command: "/tree", name: "tree", expected: "tree" },
		{ command: "/new", name: "new", expected: "new" },
		{ command: "/compact keep key details", name: "compact", expected: "compact" },
		{ command: "/dream backup /tmp/archive", name: "dream", expected: "dream" },
		{ command: "/resume", name: "resume", expected: "resume" },
		{ command: "/reload", name: "reload", expected: "reload" },
		{ command: "/quit", name: "quit", expected: "quit" },
	] as const;

	it.each(mappedBuiltinCases)("routes $command through its dashboard action without prompting", async (testCase) => {
		const { element, store, textarea } = await mountCommandComposer([
			{ name: testCase.name, description: testCase.name, source: "builtin", dashboard: true },
		]);
		const exportClick =
			testCase.expected === "export"
				? vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
				: undefined;
		for (const method of [
			api.prompt,
			api.models,
			api.stats,
			api.forkMessages,
			api.tree,
			api.newSession,
			api.compact,
			api.dream,
			api.runtimeSessions,
			api.reload,
			api.commands,
			api.stopRuntime,
			api.rename,
		]) {
			vi.mocked(method).mockClear();
		}
		store.navigate.mockClear();
		store.removeRuntime.mockClear();
		store.stopRuntime.mockClear();

		await submitComposer(textarea, testCase.command);

		expect(api.prompt).not.toHaveBeenCalled();
		expect(textarea.value).toBe("");
		switch (testCase.expected) {
			case "settings":
				expect(store.navigate).toHaveBeenCalledWith({ screen: "settings" });
				break;
			case "scoped-models":
				expect(store.navigate).toHaveBeenCalledWith({
					screen: "settings",
					target: "scoped-models",
					cwd: "/home/test/project",
				});
				break;
			case "model":
				expect((element.querySelector('input[placeholder="search models…"]') as HTMLInputElement).value).toBe(
					"claude",
				);
				break;
			case "export":
				expect(exportClick).toHaveBeenCalledOnce();
				break;
			case "import":
				expect(
					(element.querySelector('input[placeholder="/path/to/session.jsonl"]') as HTMLInputElement).value,
				).toBe("/tmp/session.jsonl");
				break;
			case "name":
				expect(api.rename).toHaveBeenCalledWith("k1", "release");
				break;
			case "session":
				expect(api.stats).toHaveBeenCalledWith("k1");
				expect(element.querySelector(".stats-popover")).not.toBeNull();
				break;
			case "fork":
				expect(api.forkMessages).toHaveBeenCalledWith("k1");
				expect(element.textContent).toContain("fork from message");
				break;
			case "tree":
				expect(api.tree).toHaveBeenCalledWith("k1");
				expect(element.textContent).toContain("session tree");
				break;
			case "new":
				expect(api.newSession).toHaveBeenCalledWith("k1");
				break;
			case "compact":
				expect(api.compact).toHaveBeenCalledWith("k1", "keep key details");
				break;
			case "dream":
				expect(api.dream).toHaveBeenCalledWith("k1", "backup /tmp/archive");
				break;
			case "resume":
				expect(api.runtimeSessions).toHaveBeenCalledWith("k1");
				expect(element.textContent).toContain("resume session");
				break;
			case "reload":
				expect(api.reload).toHaveBeenCalledWith("k1");
				expect(api.commands).toHaveBeenCalledWith("k1");
				break;
			case "quit":
				expect(api.stopRuntime).not.toHaveBeenCalled();
				expect(store.stopRuntime).toHaveBeenCalledWith("k1");
				expect(store.removeRuntime).not.toHaveBeenCalled();
				expect(store.navigate).not.toHaveBeenCalled();
				break;
		}
		exportClick?.mockRestore();
	});

	it.each([
		{ command: "/model", name: "model", title: "select model" },
		{ command: "/import", name: "import", title: "import session" },
		{ command: "/name", name: "name", title: "rename session" },
		{ command: "/compact", name: "compact", title: "compact context" },
	])("opens the expected modal for the no-argument $command form", async ({ command, name, title }) => {
		const { element, textarea } = await mountCommandComposer([
			{ name, description: name, source: "builtin", dashboard: true },
		]);
		vi.mocked(api.prompt).mockClear();

		await submitComposer(textarea, command);

		expect(api.prompt).not.toHaveBeenCalled();
		expect(element.querySelector(".modal")?.textContent).toContain(title);
	});

	it.each([
		{ command: "/dream", args: undefined },
		{ command: "/dream backup", args: "backup" },
		{ command: "/dream backup /tmp/archive", args: "backup /tmp/archive" },
	])("preserves the dashboard behavior for $command", async ({ command, args }) => {
		const { textarea } = await mountCommandComposer([
			{ name: "dream", description: "dream", source: "builtin", dashboard: true },
		]);
		vi.mocked(api.prompt).mockClear();
		vi.mocked(api.dream).mockClear();

		await submitComposer(textarea, command);

		expect(api.prompt).not.toHaveBeenCalled();
		expect(api.dream).toHaveBeenCalledWith("k1", args);
	});

	it.each(["settings", "scoped-models", "export", "session", "fork", "tree", "new", "resume", "reload", "quit"])(
		"rejects arguments for /%s with visible usage guidance",
		async (name) => {
			const { element, store, textarea } = await mountCommandComposer([
				{ name, description: name, source: "builtin", dashboard: true },
			]);
			const exportClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
			exportClick.mockClear();
			for (const method of [
				api.prompt,
				api.stats,
				api.forkMessages,
				api.tree,
				api.newSession,
				api.runtimeSessions,
				api.reload,
				api.commands,
				api.stopRuntime,
			]) {
				vi.mocked(method).mockClear();
			}
			store.navigate.mockClear();

			await submitComposer(textarea, `/${name} extra`);

			expect(api.prompt).not.toHaveBeenCalled();
			expect(element.textContent).toContain(`Usage: /${name}`);
			expect(api.stats).not.toHaveBeenCalled();
			expect(api.forkMessages).not.toHaveBeenCalled();
			expect(api.tree).not.toHaveBeenCalled();
			expect(api.newSession).not.toHaveBeenCalled();
			expect(api.runtimeSessions).not.toHaveBeenCalled();
			expect(api.reload).not.toHaveBeenCalled();
			expect(api.commands).not.toHaveBeenCalled();
			expect(api.stopRuntime).not.toHaveBeenCalled();
			expect(store.navigate).not.toHaveBeenCalled();
			expect(exportClick).not.toHaveBeenCalled();
			exportClick.mockRestore();
		},
	);

	it("excludes and intercepts every dashboard-invalid built-in", async () => {
		const invalid = ["copy", "hotkeys", "buddy"];
		const { element, textarea } = await mountCommandComposer(
			invalid.map((name) => ({ name, description: name, source: "builtin", dashboard: false })),
		);
		vi.mocked(api.prompt).mockClear();

		textarea.value = "/";
		textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
		expect(element.querySelector('[role="listbox"]')).toBeNull();
		for (const name of invalid) {
			await submitComposer(textarea, `/${name}`);
			expect(element.textContent).toContain(`/${name} is available only in the terminal UI`);
		}

		expect(api.prompt).not.toHaveBeenCalled();
	});

	it("surfaces the fail-closed RPC rejection when built-in discovery fails", async () => {
		vi.mocked(api.commands).mockRejectedValueOnce(new Error("command discovery failed"));
		vi.mocked(api.prompt).mockRejectedValueOnce(
			new Error("Built-in slash command /fork must be handled by the RPC client; it was not sent to the model."),
		);
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: { k1: createSessionViewState("k1") },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k1" />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
		textarea.value = "/fork";
		textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
		textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.prompt).toHaveBeenCalledWith("k1", "/fork");
		expect(el.textContent).toContain("was not sent to the model");
		expect(textarea.value).toBe("/fork");
	});

	it("fails closed while built-in discovery is still pending, then dispatches after discovery", async () => {
		let resolveCommands: ((value: { commands: CommandDto[] }) => void) | undefined;
		vi.mocked(api.commands).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveCommands = resolve;
				}),
		);
		vi.mocked(api.prompt).mockRejectedValueOnce(
			new Error("Built-in slash command /fork must be handled by the RPC client; it was not sent to the model."),
		);
		const baseStore = makeStore() as any;
		const store = {
			...baseStore,
			sessions: { k1: createSessionViewState("k1") },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: vi.fn(async () => {}),
		};
		const element = mount(() => <SessionScreen store={store} sessionKey="k1" />);
		await new Promise((resolve) => setTimeout(resolve, 0));
		const textarea = element.querySelector("textarea") as HTMLTextAreaElement;
		vi.mocked(api.prompt).mockClear();

		await submitComposer(textarea, "/fork");

		expect(api.prompt).toHaveBeenCalledWith("k1", "/fork");
		expect(element.textContent).toContain("was not sent to the model");
		expect(textarea.value).toBe("/fork");

		resolveCommands?.({
			commands: [{ name: "fork", description: "Fork", source: "builtin", dashboard: true }],
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		await submitComposer(textarea, "/fork");

		expect(api.prompt).toHaveBeenCalledOnce();
		expect(api.forkMessages).toHaveBeenCalledWith("k1");
		expect(element.textContent).toContain("fork from message");
		expect(textarea.value).toBe("");
	});

	it.each(["/forklift", "/unknown with args"])(
		"sends unrecognized slash text %s to the model unchanged",
		async (text) => {
			const { textarea } = await mountCommandComposer([
				{ name: "fork", description: "Fork", source: "builtin", dashboard: true },
			]);
			vi.mocked(api.prompt).mockClear();

			await submitComposer(textarea, text);

			expect(api.prompt).toHaveBeenCalledWith("k1", text);
		},
	);

	it("slash command composer sends raw slash text after arguments are entered", async () => {
		vi.mocked(api.commands).mockResolvedValue({
			commands: [{ name: "skill:review", description: "Review code", source: "skill" }],
		});
		vi.mocked(api.prompt).mockClear();
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: { k1: createSessionViewState("k1") },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k1" />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;

		textarea.value = "/skill:review args";
		textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
		textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

		expect(api.prompt).toHaveBeenCalledWith("k1", "/skill:review args");
	});

	it("composer Enter does not submit on mobile", async () => {
		stubMobile(true);
		vi.mocked(api.prompt).mockClear();
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: { k1: createSessionViewState("k1") },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k1" />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;

		textarea.value = "line one";
		textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
		textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

		expect(api.prompt).not.toHaveBeenCalled();
	});

	it("loaded context modal renders resources and empty sections", async () => {
		vi.mocked(api.resources).mockResolvedValueOnce({
			contextFiles: [{ path: "/home/test/project/AGENTS.md" }],
			skills: [{ name: "review", description: "Review code" }],
			extensions: [{ name: "demo", path: "/tmp/ext.ts" }],
			promptTemplates: [{ name: "plan", description: "Plan work" }],
			systemPromptPresent: true,
		});
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: { k1: createSessionViewState("k1") },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k1" />);
		(el.querySelector(".session-bar .session-controls .switcher:last-child") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		[...el.querySelectorAll("button")].find((button) => button.textContent?.includes("loaded context"))?.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain("loaded context");
		expect(el.textContent).toContain("~/project/AGENTS.md");
		expect(el.textContent).toContain("review");
		expect(el.textContent).toContain("Review code");
		expect(el.textContent).toContain("demo");
		expect(el.textContent).toContain("system prompt: custom");

		vi.mocked(api.resources).mockResolvedValueOnce({
			contextFiles: [],
			skills: [],
			extensions: [],
			promptTemplates: [],
			systemPromptPresent: false,
		});
		[...el.querySelectorAll("button")].find((button) => button.textContent?.includes("loaded context"))?.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(el.textContent).toContain("none");
	});

	it("files lists the home place first even when places resolves asynchronously", async () => {
		vi.mocked(api.places).mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
			return { places: [{ label: "home", path: "/home/slow" }] };
		});
		vi.mocked(api.listFiles).mockResolvedValue({
			path: "/home/slow",
			entries: [],
			contextTrust: { canonicalTarget: "/home/slow", state: "untrusted" },
		});

		const store = makeStore();
		mount(() => <FilesScreen store={store} />);
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(api.listFiles).toHaveBeenCalledWith("/home/slow");
		expect(vi.mocked(api.listFiles).mock.calls.some(([target]) => target === "/")).toBe(false);
	});

	describe("Fleet sort controls", () => {
		const date = (day: number) => `2026-01-${String(day).padStart(2, "0")}T00:00:00.000Z`;
		const disk = (id: string, cwd: string, modified: number): SessionInfoDto => ({
			id,
			path: `/sessions/${id}.jsonl`,
			cwd,
			name: id,
			created: date(modified),
			modified: date(modified),
			messageCount: 1,
			firstMessage: id,
		});
		const names = (el: HTMLElement) => [...el.querySelectorAll(".session-card .name")].map((n) => n.textContent);
		const header = (el: ParentNode, key: Exclude<FleetSortKey, "default">) =>
			el.querySelector<HTMLButtonElement>(`.fleet-sort-header[data-sort-key="${key}"]`)!;
		const diskNames = (el: ParentNode) => [...el.querySelectorAll(".disk-row .name")].map((n) => n.textContent);
		function fixture(runtimes: RuntimeInfoDto[], diskSessions: SessionInfoDto[] = []) {
			const [fleet, setFleet] = createSignal<FleetDto>({ runtimes, diskSessions });
			const store = {
				...makeStore(),
				fleet,
				navigate: vi.fn(),
				upsertRuntime: vi.fn(),
				refreshDiskSessions: vi.fn(async () => {}),
			};
			const { container: el, dispose } = mountDisposable(() => <FleetScreen store={store} />);
			disposers.push(dispose);
			return { el, store, setFleet, dispose };
		}

		describe("Fleet metadata filters", () => {
			function search(el: HTMLElement, query: string): HTMLInputElement {
				const input = el.querySelector<HTMLInputElement>("#fleet-search")!;
				input.value = query;
				input.dispatchEvent(new InputEvent("input", { bubbles: true }));
				return input;
			}
			const attention = (el: HTMLElement) => el.querySelectorAll<HTMLButtonElement>(".fleet-count-filter")[1];
			const clear = (el: HTMLElement) => el.querySelector<HTMLButtonElement>(".fleet-clear-filters")!;

			it("keeps total counts, live attention scope and displayed result counts distinct without requesting data", () => {
				const a = { ...runtimeInfo("Alpha", "/live/a"), needsAttention: true };
				const b = runtimeInfo("Beta", "/live/b");
				b.state.sessionFile = "/sessions/Beta.jsonl";
				const { el } = fixture([b, a], [disk("Beta", "/old/b", 2), disk("Past", "/past", 1)]);
				const requests = [api.sessions, api.fleet, api.hydrate, api.stats, api.runtime];
				for (const request of requests) vi.mocked(request).mockClear();
				expect(el.querySelector("label[for='fleet-search']")?.textContent).toBe("Search sessions");
				expect(el.querySelector<HTMLInputElement>("#fleet-search")?.type).toBe("search");
				expect(clear(el).disabled).toBe(true);
				attention(el).click();
				expect(names(el)).toEqual(["Alpha"]);
				expect(diskNames(el)).toEqual(["Past"]);
				expect(attention(el).getAttribute("aria-pressed")).toBe("true");
				search(el, " beta ");
				expect(names(el)).toEqual([]);
				expect(diskNames(el)).toEqual([]); // matching live file never becomes history
				expect(el.querySelector(".fleet-counts")?.textContent).toContain("2 live");
				expect(el.querySelector(".fleet-counts")?.textContent).toContain("1 needs attention");
				expect(el.querySelector(".fleet-counts")?.textContent).toContain("2 on disk");
				expect(el.querySelector(".fleet-filter-results")?.textContent).toContain("live sessions only");
				expect(el.querySelector(".fleet-filter-results")?.textContent).toContain("0 matching live sessions");
				expect(el.querySelector(".fleet-filter-results")?.getAttribute("aria-live")).toBe("polite");
				expect(el.textContent).not.toContain("No sessions yet.");
				clear(el).click();
				expect(names(el)).toEqual(["Alpha", "Beta"]);
				expect(diskNames(el)).toEqual(["Past"]);
				for (const request of requests) expect(request).not.toHaveBeenCalled();
			});

			it("filters complete groups before preview and reranks groups using their matching leading member", () => {
				const entries = [
					disk("unrelated newest", "/a", 20),
					disk("unrelated second", "/a", 19),
					disk("unrelated third", "/a", 18),
					disk("Needle one", "/a", 1),
					disk("Needle two", "/b", 10),
				];
				const { el } = fixture([], entries);
				expect(diskNames(el)).not.toContain("Needle one");
				search(el, " NEEDLE ");
				expect(diskNames(el)).toEqual(["Needle two", "Needle one"]);
				expect([...el.querySelectorAll(".group-head h3")].map((e) => e.textContent)).toEqual(["/b", "/a"]);
				expect(el.querySelector(".fleet-filter-results")?.textContent).toContain("2 matching past sessions");
				search(el, "/a");
				expect(diskNames(el)).toEqual(["unrelated newest", "unrelated second", "unrelated third"]);
				expect(el.querySelector(".disk-more")?.textContent).toContain("all 4 matches");
				el.querySelector<HTMLButtonElement>(".disk-more")!.click();
				expect(diskNames(el)).toHaveLength(4);
				search(el, "Needle two");
				clear(el).click();
				expect(el.querySelector(".disk-more")?.textContent).toContain("show fewer");
				expect(diskNames(el)).toHaveLength(5);
			});

			it("keeps filter clearing separate from sorting and resets only screen-local state on remount", () => {
				const a = { ...runtimeInfo("Alpha", "/a"), needsAttention: true };
				const b = runtimeInfo("Beta", "/b");
				const { el, dispose } = fixture([a, b], [disk("Past", "/past", 1)]);
				header(el, "name").click();
				header(el, "name").click();
				search(el, "Alpha");
				attention(el).click();
				el.querySelector<HTMLButtonElement>(".fleet-sort-reset")!.click();
				expect(el.querySelector<HTMLInputElement>("#fleet-search")!.value).toBe("Alpha");
				expect(attention(el).getAttribute("aria-pressed")).toBe("true");
				header(el, "name").click();
				header(el, "name").click();
				clear(el).click();
				expect(names(el)).toEqual(["Beta", "Alpha"]);
				expect(header(el, "name").dataset.sortDirection).toBe("desc");
				search(el, "Alpha");
				attention(el).click();
				dispose();
				el.remove();
				const remounted = fixture([a, b]).el;
				expect(names(remounted)).toEqual(["Beta", "Alpha"]);
				expect(remounted.querySelector<HTMLInputElement>("#fleet-search")!.value).toBe("");
				expect(attention(remounted).getAttribute("aria-pressed")).toBe("false");
				expect(header(remounted, "name").dataset.sortDirection).toBe("desc");
			});

			it("applies a pending search to late inventory and live-attention updates without moving input focus", async () => {
				const a = runtimeInfo("Needle live", "/live");
				a.state.sessionName = "Needle live";
				const { el, setFleet } = fixture([a]);
				const input = search(el, "needle");
				input.focus();
				attention(el).click(); // programmatic click does not deliberately move keyboard focus
				expect(names(el)).toEqual([]);
				setFleet({
					runtimes: [{ ...a, needsAttention: true }],
					diskSessions: [disk("Other", "/other", 2), disk("Needle saved", "/past", 1)],
				});
				await Promise.resolve();
				expect(document.activeElement).toBe(input);
				expect(names(el)).toEqual(["Needle live"]);
				expect(diskNames(el)).toEqual(["Needle saved"]);
				expect(input.value).toBe("needle");
				setFleet({ runtimes: [{ ...a, needsAttention: false }], diskSessions: [] });
				expect(names(el)).toEqual([]);
				expect(attention(el).getAttribute("aria-pressed")).toBe("true");
				expect(attention(el).textContent).toBe("0 needs attention");
				expect(attention(el).disabled).toBe(false);
			});

			it("retains exact action and delete-confirmation targets through filtering and fresh inventory replacement", async () => {
				const target = disk("Needle target", "/historical/target", 1);
				const a = { ...runtimeInfo("Needle live", "/a"), needsAttention: true };
				const b = runtimeInfo("Other live", "/b");
				const { el, store, setFleet } = fixture([b, a], [disk("Other past", "/other", 2), target]);
				search(el, "needle");
				attention(el).click();
				el.querySelector<HTMLButtonElement>(".session-card .btn-primary")!.click();
				expect(store.navigate).toHaveBeenCalledWith({ screen: "session", key: "Needle live" });
				el.querySelector<HTMLButtonElement>(".session-card .btn-danger")!.click();
				await vi.waitFor(() => expect(api.stopRuntime).toHaveBeenCalledWith("Needle live"));
				el.querySelector<HTMLButtonElement>(".disk-row .btn-danger")!.click();
				setFleet({ runtimes: [b, a], diskSessions: [{ ...target, name: "Renamed away" }] });
				expect(diskNames(el)).toEqual([]);
				el.querySelector<HTMLButtonElement>(".modal .btn-danger")!.click();
				await vi.waitFor(() => expect(api.deleteSession).toHaveBeenCalledWith(target.path));
			});

			it("keeps the rename target bound to its file through filtering, reordering, and fresh inventory", async () => {
				const target = disk("Needle target", "/historical/target", 1);
				const other = disk("Other past", "/other", 2);
				const { el, setFleet } = fixture([], [other, target]);
				search(el, "needle");
				[...el.querySelectorAll<HTMLButtonElement>(".disk-row .actions .btn")]
					.find((button) => button.textContent === "rename")!
					.click();
				// Fresh inventory replaces objects, reorders rows, and the filter now hides the target row.
				setFleet({ runtimes: [], diskSessions: [{ ...target, name: "Renamed elsewhere" }, other] });
				expect(diskNames(el)).toEqual([]);
				const input = el.querySelector<HTMLInputElement>("#rename-session-name")!;
				expect(input.value).toBe("Needle target");
				input.value = "Needle renamed";
				input.dispatchEvent(new InputEvent("input", { bubbles: true }));
				el.querySelector<HTMLButtonElement>(".rename-session-modal .btn-primary")!.click();
				await vi.waitFor(() => expect(api.renameDiskSession).toHaveBeenCalledWith(target.path, "Needle renamed"));
			});

			it("searches the recorded historical path and keeps its missing-directory chooser bound to that exact file", async () => {
				const target = { ...disk("Target", "/home/test/Old-project", 1), cwdAvailable: false };
				const { el } = fixture([], [disk("Other", "/other", 2), target]);
				vi.mocked(api.createRuntime).mockClear();
				search(el, " ~/OLD-project ");
				expect(diskNames(el)).toEqual(["Target"]);
				el.querySelector<HTMLButtonElement>(".disk-row .btn")!.click();
				expect(el.querySelector(".resume-historical-cwd")?.textContent).toBe(target.cwd);
				expect(api.createRuntime).not.toHaveBeenCalled();
				const input = el.querySelector<HTMLInputElement>("#resume-runtime-cwd")!;
				input.value = "/replacement";
				input.dispatchEvent(new InputEvent("input", { bubbles: true }));
				el.querySelector<HTMLButtonElement>(".resume-session-modal .btn-primary")!.click();
				await vi.waitFor(() =>
					expect(api.createRuntime).toHaveBeenCalledWith("/replacement", { sessionPath: target.path }),
				);
				expect(target.cwd).toBe("/home/test/Old-project");
			});

			it("shows genuine empty inventory separately and preserves error banners with no matching results", () => {
				const { el: empty, dispose: disposeEmpty } = fixture([]);
				search(empty, "missing");
				expect(empty.textContent).toContain("No sessions yet.");
				expect(empty.querySelector("#fleet-search")).not.toBeNull();
				expect(clear(empty).disabled).toBe(false);
				disposeEmpty();
				empty.remove();
				const base = makeStore();
				const el = mount(() => (
					<FleetScreen
						store={{
							...base,
							fleet: () => ({ runtimes: [runtimeInfo("Other")], diskSessions: [disk("Past", "/past", 1)] }),
							fleetError: () => "inventory unavailable",
							fleetStatsError: () => "stats unavailable",
						}}
					/>
				));
				search(el, "missing");
				expect(el.textContent).toContain("No live sessions match these filters.");
				expect(el.textContent).toContain("No past sessions match this search.");
				expect(el.textContent).not.toContain("No sessions yet.");
				expect(el.textContent).toContain("inventory unavailable");
				expect(el.textContent).toContain("stats unavailable");
				expect(header(el, "name")).not.toBeNull();
			});

			it("counts unknown creation dates only on the live cards the filters leave visible", () => {
				const dated = { ...runtimeInfo("Charlie", "/live/c"), needsAttention: true };
				dated.state.sessionFile = "/sessions/Charlie.jsonl";
				const undatedA = { ...runtimeInfo("Alpha", "/live/a"), needsAttention: true };
				const undatedB = runtimeInfo("Bravo", "/live/b");
				const { el } = fixture([dated, undatedA, undatedB], [disk("Charlie", "/live/c", 1)]);
				header(el, "created").click();
				expect(names(el)).toEqual(["Charlie", "Alpha", "Bravo"]);
				expect(el.querySelector(".fleet-live-note")?.textContent).toBe(
					"2 live sessions have no known creation date yet, so they are listed last.",
				);
				attention(el).click(); // hides Bravo
				expect(names(el)).toEqual(["Charlie", "Alpha"]);
				expect(el.querySelector(".fleet-live-note")?.textContent).toBe(
					"1 live session has no known creation date yet, so it is listed last.",
				);
				search(el, "charlie"); // leaves only the card whose creation date is known
				expect(names(el)).toEqual(["Charlie"]);
				expect(el.querySelector(".fleet-live-note")).toBeNull();
				clear(el).click();
				expect(el.querySelector(".fleet-live-note")?.textContent).toContain("2 live sessions");
			});
		});

		describe("narrow-screen disclosures", () => {
			const toggle = (el: ParentNode, section: "live" | "past", panel: "search" | "sort") =>
				el.querySelector<HTMLButtonElement>(
					`.${section}-sessions .fleet-panel-toggle${panel === "sort" ? ".fleet-sort-toggle" : ":not(.fleet-sort-toggle)"}`,
				);
			const panel = (el: ParentNode, id: string) => el.querySelector<HTMLElement>(`#${id}`)!;
			const keys = (root: ParentNode) =>
				[...root.querySelectorAll<HTMLElement>(".fleet-sort-header")].map((button) => button.dataset.sortKey);

			it("folds search and sorting behind closed, wired heading toggles only on narrow screens", () => {
				const live = [runtimeInfo("b", "/b"), runtimeInfo("a", "/a")];
				const past = [disk("p1", "/p", 1)];
				const wide = fixture(live, past);
				expect(wide.el.querySelector(".fleet-panel-toggle")).toBeNull();
				expect(wide.el.querySelector(".fleet-filters #fleet-search")).not.toBeNull();
				wide.dispose();

				stubMobile(true);
				const { el } = fixture(live, past);
				expect(el.querySelector(".fleet-filters")).toBeNull();
				expect(toggle(el, "past", "search")).toBeNull();
				const search = toggle(el, "live", "search")!;
				for (const [button, id] of [
					[search, "fleet-search-panel"],
					[toggle(el, "live", "sort")!, "fleet-live-sort-panel"],
					[toggle(el, "past", "sort")!, "fleet-past-sort-panel"],
				] as const) {
					expect(button.getAttribute("aria-expanded")).toBe("false");
					expect(button.getAttribute("aria-controls")).toBe(id);
					expect(panel(el, id).hidden).toBe(true);
					button.click();
					expect(button.getAttribute("aria-expanded")).toBe("true");
					expect(panel(el, id).hidden).toBe(false);
				}
				// One labelled input; the past panel replaces the table's sorting row.
				expect(el.querySelectorAll("#fleet-search")).toHaveLength(1);
				expect(el.querySelector("label[for='fleet-search']")?.classList.contains("fleet-visually-hidden")).toBe(
					true,
				);
				expect(el.querySelector(".fleet-search-row .fleet-clear-filters")?.getAttribute("aria-label")).toBe(
					"Clear filters",
				);
				expect(el.querySelector(".fleet-section-head .fleet-sort-header")).toBeNull();
				expect(keys(panel(el, "fleet-live-sort-panel"))).toEqual([
					"name",
					"created",
					"started",
					"activity",
					"path",
				]);
				expect(keys(panel(el, "fleet-past-sort-panel"))).toEqual(["name", "created", "activity", "path"]);
				expect(panel(el, "fleet-past-sort-panel").querySelector(".fleet-sort-reset")).not.toBeNull();
				search.click();
				expect(search.getAttribute("aria-expanded")).toBe("false");
			});

			it("opens search for active filters, labels both sort toggles with the shared order and resets on remount", () => {
				stubMobile(true);
				const live = [{ ...runtimeInfo("b", "/b"), needsAttention: true }, runtimeInfo("a", "/a")];
				const past = [disk("p1", "/p", 1)];
				const { el, dispose } = fixture(live, past);
				const search = toggle(el, "live", "search")!;
				const counts = () => el.querySelectorAll<HTMLButtonElement>(".fleet-count-filter");
				counts()[1].click();
				expect(search.getAttribute("aria-expanded")).toBe("true");
				expect(search.classList.contains("fleet-panel-toggle-active")).toBe(true);
				expect(el.querySelector(".fleet-filter-results")?.textContent).toContain("live sessions only");
				search.click(); // cannot collapse over an active filter
				expect(search.getAttribute("aria-expanded")).toBe("true");
				expect(document.activeElement).toBe(el.querySelector("#fleet-search"));
				counts()[0].click();
				expect(search.getAttribute("aria-expanded")).toBe("true");

				const liveSort = toggle(el, "live", "sort")!;
				const pastSort = toggle(el, "past", "sort")!;
				expect(liveSort.textContent).toBe("sort");
				expect(liveSort.getAttribute("aria-label")).toBe("Sort: Default");
				liveSort.click();
				header(panel(el, "fleet-live-sort-panel"), "activity").click();
				for (const button of [liveSort, pastSort]) {
					expect(button.textContent).toBe("Last activity↓");
					expect(button.getAttribute("aria-label")).toBe("Sort: Last activity, descending");
					expect(button.classList.contains("fleet-panel-toggle-active")).toBe(true);
				}
				dispose();

				// Disclosures are screen-local like the filters; the sort preference persists.
				const remounted = fixture(live, past).el;
				for (const button of [
					toggle(remounted, "live", "search")!,
					toggle(remounted, "live", "sort")!,
					toggle(remounted, "past", "sort")!,
				]) {
					expect(button.getAttribute("aria-expanded")).toBe("false");
				}
				expect(toggle(remounted, "live", "sort")!.textContent).toBe("Last activity↓");
			});

			it("keeps search reachable in the past heading or in place when no live section is shown", () => {
				stubMobile(true);
				const withHistory = fixture([], [disk("p1", "/p", 1)]);
				expect(withHistory.el.querySelector(".live-sessions")).toBeNull();
				expect(withHistory.el.querySelector(".fleet-filters")).toBeNull();
				toggle(withHistory.el, "past", "search")!.click();
				expect(panel(withHistory.el, "fleet-search-panel").hidden).toBe(false);
				// A live-only attention filter brings back the live heading, which then holds search.
				withHistory.el.querySelectorAll<HTMLButtonElement>(".fleet-count-filter")[1].click();
				expect(toggle(withHistory.el, "live", "search")?.getAttribute("aria-expanded")).toBe("true");
				expect(toggle(withHistory.el, "past", "search")).toBeNull();
				withHistory.dispose();

				const empty = fixture([], []);
				expect(empty.el.textContent).toContain("No sessions yet.");
				expect(empty.el.querySelector(".fleet-filters #fleet-search")).not.toBeNull();
				expect(empty.el.querySelector(".fleet-panel-toggle")).toBeNull();
			});
		});

		it("exposes five native sort keys and Reset, defaults first clicks, reverses, persists and adds no requests", () => {
			const runtimes = [runtimeInfo("b", "/b"), runtimeInfo("a", "/a")];
			const { el } = fixture(runtimes);
			const buttons = [...el.querySelectorAll<HTMLButtonElement>(".live-sessions .fleet-sort-header")];
			const reset = el.querySelector<HTMLButtonElement>(".fleet-sort-reset")!;
			expect(buttons.map((button) => button.dataset.sortKey)).toEqual([
				"name",
				"created",
				"started",
				"activity",
				"path",
			]);
			expect(el.querySelector("select, .fleet-sort-toolbar, [role='toolbar']")).toBeNull();
			expect(reset.type).toBe("button");
			expect(reset.getAttribute("aria-label")).toBe("Reset Fleet sorting");
			expect(reset.disabled).toBe(true);
			expect(names(el)).toEqual(["a", "b"]);
			expect(window.localStorage.getItem(FLEET_SORT_KEY)).toBeNull();
			expect(el.querySelector("#fleet-sort-help")?.classList.contains("fleet-visually-hidden")).toBe(true);
			expect(el.querySelector("#fleet-sort-help")?.tagName).toBe("OUTPUT");
			for (const button of buttons) {
				expect(button.type).toBe("button");
				expect(button.disabled).toBe(false);
				expect(button.getAttribute("aria-pressed")).toBe("false");
				expect(button.hasAttribute("data-sort-direction")).toBe(false);
				expect(button.querySelector(".fleet-sort-arrow")?.textContent).toBe("↕");
			}
			const requests = [
				api.sessions,
				api.fleet,
				api.hydrate,
				api.stats,
				api.runtime,
				api.createRuntime,
				api.stopRuntime,
				api.deleteSession,
			];
			for (const request of requests) vi.mocked(request).mockClear();
			reset.click();
			expect(window.localStorage.getItem(FLEET_SORT_KEY)).toBeNull();
			for (const { key, label } of FLEET_SORT_OPTIONS) {
				if (key === "default") continue;
				const button = header(el, key);
				const direction = key === "created" || key === "started" || key === "activity" ? "desc" : "asc";
				const reversed = direction === "asc" ? "desc" : "asc";
				expect(button.getAttribute("aria-label")).toBe(`Sort by ${label}`);
				button.click();
				expect(button.dataset.sortDirection).toBe(direction);
				expect(button.getAttribute("aria-pressed")).toBe("true");
				expect(button.getAttribute("aria-label")).toBe(
					`Sort by ${label}, ${direction === "asc" ? "ascending" : "descending"}`,
				);
				expect(reset.disabled).toBe(false);
				expect(JSON.parse(window.localStorage.getItem(FLEET_SORT_KEY)!)).toEqual({ key, direction });
				button.click();
				expect(button.dataset.sortDirection).toBe(reversed);
				expect(button.getAttribute("aria-label")).toBe(
					`Sort by ${label}, ${reversed === "asc" ? "ascending" : "descending"}`,
				);
				expect(JSON.parse(window.localStorage.getItem(FLEET_SORT_KEY)!)).toEqual({ key, direction: reversed });
				if (key === "name") expect(names(el)).toEqual(["b", "a"]);
			}
			const remounted = fixture(runtimes).el;
			expect(header(remounted, "path").dataset.sortDirection).toBe("desc");
			expect(names(remounted)).toEqual(["b", "a"]);
			reset.click();
			expect(reset.disabled).toBe(true);
			expect(names(el)).toEqual(["a", "b"]);
			expect(names(remounted)).toEqual(["a", "b"]);
			expect(JSON.parse(window.localStorage.getItem(FLEET_SORT_KEY)!)).toEqual(DEFAULT_FLEET_SORT);
			for (const button of buttons) {
				expect(button.getAttribute("aria-pressed")).toBe("false");
				expect(button.hasAttribute("data-sort-direction")).toBe(false);
			}
			for (const request of requests) expect(request).not.toHaveBeenCalled();
		});

		it("shares one history table and heading row across project groups without repeating sort controls", () => {
			const { el } = fixture(
				[],
				[
					disk("Zulu", "/a", 6),
					disk("Yankee", "/a", 5),
					disk("Xray", "/a", 4),
					disk("Whiskey", "/a", 3),
					disk("Bravo", "/b", 2),
					disk("Charlie", "/c", 1),
				],
			);
			const past = el.querySelector<HTMLElement>(".past-sessions")!;
			const table = past.querySelector<HTMLTableElement>(".fleet-session-table")!;
			const thead = table.querySelector("thead")!;
			expect(past.querySelectorAll("table")).toHaveLength(1);
			expect(table.querySelectorAll("thead")).toHaveLength(1);
			expect(thead.querySelectorAll("tr")).toHaveLength(1);
			expect(thead.querySelectorAll("th")).toHaveLength(5);
			for (const th of thead.querySelectorAll("th")) {
				expect(th.getAttribute("scope")).toBe("col");
				expect(th.tagName).toBe("TH");
			}
			for (const id of ["fleet-messages-column", "fleet-actions-column"]) {
				const th = thead.querySelector(`#${id}`)!;
				expect(th.querySelector("button, a, input, select, [role='button'], [tabindex]")).toBeNull();
				expect(th.hasAttribute("tabindex")).toBe(false);
				expect(th.hasAttribute("aria-sort")).toBe(false);
			}
			expect(
				[...thead.querySelectorAll(".fleet-sort-header")].map((button) => button.getAttribute("data-sort-key")),
			).toEqual(["name", "created", "activity"]);
			expect([...thead.querySelectorAll("th")].map((th) => th.textContent?.replace(/[↕↑↓]/g, ""))).toEqual([
				"Session",
				"Created",
				"Last activity",
				"Messages",
				"Actions",
			]);
			expect(past.querySelectorAll(".fleet-section-head .fleet-sort-header")).toHaveLength(1);
			expect(header(past.querySelector(".fleet-section-head")!, "path")).not.toBeNull();
			expect(past.querySelectorAll(".fleet-sort-reset")).toHaveLength(1);
			const groups = [...table.querySelectorAll<HTMLElement>("tbody.project-group")];
			expect(groups).toHaveLength(3);
			expect(groups.map((group) => group.querySelector(".group-head h3")?.textContent)).toEqual(["/a", "/b", "/c"]);
			for (const group of groups) {
				expect(group.parentElement).toBe(table);
				expect(group.querySelector("thead, .fleet-sort-header, .fleet-sort-reset")).toBeNull();
				for (const row of group.querySelectorAll(".disk-row")) {
					expect(row.querySelector(".name")).not.toBeNull();
					expect([...row.querySelectorAll(".actions button")].map((button) => button.textContent)).toEqual([
						"resume",
						"rename",
						"delete",
					]);
				}
			}
			expect(groups[0].querySelectorAll(".disk-row")).toHaveLength(3);
			expect(groups[0].querySelector(".disk-more")?.textContent).toContain("all 4 on disk");
			header(thead, "name").click();
			expect([...table.querySelectorAll(".group-head h3")].map((heading) => heading.textContent)).toEqual([
				"/b",
				"/c",
				"/a",
			]);
			expect(past.querySelector("table")).toBe(table);
			expect(table.querySelector("thead")).toBe(thead);
			expect([...table.querySelectorAll("tbody.project-group")]).toEqual([groups[1], groups[2], groups[0]]);
			expect(diskNames(groups[0])).toEqual(["Whiskey", "Xray", "Yankee"]);
		});

		it.each([
			{ key: "name", firstDirection: "asc", column: "fleet-session-column" },
			{ key: "created", firstDirection: "desc", column: "fleet-created-column" },
			{ key: "activity", firstDirection: "desc", column: "fleet-activity-column" },
			{ key: "path", firstDirection: "asc", column: undefined },
		] as const)(
			"shares $key arrows and directions between live and history, with aria-sort only on its column",
			({ key, firstDirection, column }) => {
				const a = runtimeInfo("a", "/a");
				const b = runtimeInfo("b", "/b");
				a.state.sessionFile = "/sessions/a.jsonl";
				b.state.sessionFile = "/sessions/b.jsonl";
				a.lastActivity = date(1);
				b.lastActivity = date(2);
				const { el } = fixture(
					[b, a],
					[disk("a", "/a", 1), disk("b", "/b", 2), disk("Alpha", "/history/a", 1), disk("Zulu", "/history/z", 2)],
				);
				const live = el.querySelector<HTMLElement>(".live-sessions")!;
				const past = el.querySelector<HTMLElement>(".past-sessions")!;
				const label = FLEET_SORT_OPTIONS.find((option) => option.key === key)!.label;
				const assertDirection = (direction: "asc" | "desc") => {
					for (const button of el.querySelectorAll<HTMLButtonElement>(".fleet-sort-header")) {
						const active = button.dataset.sortKey === key;
						expect(button.getAttribute("aria-pressed")).toBe(String(active));
						expect(button.classList.contains("active")).toBe(active);
						expect(button.dataset.sortDirection).toBe(active ? direction : undefined);
						expect(button.querySelector(".fleet-sort-arrow")?.textContent).toBe(
							active ? (direction === "asc" ? "↑" : "↓") : "↕",
						);
						expect(button.querySelector(".fleet-sort-arrow")?.getAttribute("aria-hidden")).toBe("true");
						if (active)
							expect(button.getAttribute("aria-label")).toBe(
								`Sort by ${label}, ${direction === "asc" ? "ascending" : "descending"}`,
							);
					}
					const sortedColumns = [...past.querySelectorAll("thead th[aria-sort]")];
					expect(sortedColumns).toEqual(column ? [past.querySelector(`#${column}`)] : []);
					if (column)
						expect(sortedColumns[0].getAttribute("aria-sort")).toBe(
							direction === "asc" ? "ascending" : "descending",
						);
					expect(names(el)).toEqual(direction === "asc" ? ["a", "b"] : ["b", "a"]);
					expect(diskNames(past)).toEqual(direction === "asc" ? ["Alpha", "Zulu"] : ["Zulu", "Alpha"]);
				};
				expect(past.querySelector("thead th[aria-sort]")).toBeNull();
				header(live, key).click();
				assertDirection(firstDirection);
				header(past, key).click();
				assertDirection(firstDirection === "asc" ? "desc" : "asc");
				past.querySelector<HTMLButtonElement>(".fleet-sort-reset")!.click();
				expect(past.querySelector("thead th[aria-sort]")).toBeNull();
				for (const button of el.querySelectorAll<HTMLButtonElement>(".fleet-sort-header")) {
					expect(button.getAttribute("aria-pressed")).toBe("false");
					expect(button.hasAttribute("data-sort-direction")).toBe(false);
					expect(button.querySelector(".fleet-sort-arrow")?.textContent).toBe("↕");
				}
				for (const reset of el.querySelectorAll<HTMLButtonElement>(".fleet-sort-reset"))
					expect(reset.disabled).toBe(true);
			},
		);

		it("keeps Messages informational rather than introducing a message-count sort", () => {
			const { el } = fixture(
				[],
				[
					{ ...disk("Alpha", "/a", 1), messageCount: 99 },
					{ ...disk("Beta", "/a", 2), messageCount: 1 },
					{ ...disk("Zulu", "/a", 3), messageCount: 40 },
				],
			);
			header(el, "name").click();
			const messages = el.querySelector<HTMLElement>("thead #fleet-messages-column")!;
			expect(messages.textContent).toBe("Messages");
			expect(messages.getAttribute("scope")).toBe("col");
			expect(messages.querySelector("button, a, input, select, [role='button'], [tabindex]")).toBeNull();
			expect(messages.hasAttribute("tabindex")).toBe(false);
			expect(messages.hasAttribute("aria-sort")).toBe(false);
			expect(messages.hasAttribute("data-sort-key")).toBe(false);
			const preference = window.localStorage.getItem(FLEET_SORT_KEY);
			messages.click();
			expect(diskNames(el)).toEqual(["Alpha", "Beta", "Zulu"]);
			expect([...el.querySelectorAll(".disk-messages")].map((cell) => cell.textContent)).toEqual(["99", "1", "40"]);
			for (const cell of el.querySelectorAll(".disk-messages"))
				expect(cell.getAttribute("headers")).toBe("fleet-messages-column");
			expect(window.localStorage.getItem(FLEET_SORT_KEY)).toBe(preference);
			expect(header(el, "name").dataset.sortDirection).toBe("asc");
			expect(el.querySelectorAll("thead th[aria-sort]")).toHaveLength(1);
			expect(messages.hasAttribute("aria-sort")).toBe(false);
		});

		it("renders creation and activity as semantic times, with em dashes and no time for unknown or invalid dates", () => {
			const known = { ...disk("Known", "/a", 1), modified: date(2) };
			const { el } = fixture(
				[],
				[
					known,
					{ ...disk("Unknown", "/a", 3), created: "", modified: "" },
					{ ...disk("Invalid", "/a", 4), created: "not a creation date", modified: "not an activity date" },
				],
			);
			const rows = [...el.querySelectorAll(".disk-row")];
			const knownRow = rows.find((row) => row.querySelector(".name")?.textContent === "Known")!;
			for (const [selector, value, column] of [
				[".disk-created", known.created, "fleet-created-column"],
				[".disk-activity", known.modified, "fleet-activity-column"],
			]) {
				const cell = knownRow.querySelector(selector)!;
				const time = cell.querySelector<HTMLTimeElement>("time")!;
				expect(cell.getAttribute("headers")).toBe(column);
				expect(time.dateTime).toBe(value);
				expect(time.getAttribute("title")).toBe(new Date(value).toLocaleString());
				expect(time.textContent).toBeTruthy();
			}
			for (const row of rows.filter((row) => row !== knownRow)) {
				for (const [selector, label] of [
					[".disk-created", "session creation"],
					[".disk-activity", "last activity"],
				]) {
					const cell = row.querySelector(selector)!;
					expect(cell.textContent).toBe("—");
					expect(cell.querySelector("time")).toBeNull();
					expect(cell.querySelector("span")?.getAttribute("title")).toBe(`Unknown ${label}`);
				}
			}
			for (const key of ["created", "activity"] as const) {
				header(el, key).click();
				expect(diskNames(el)[0]).toBe("Known");
				header(el, key).click();
				expect(diskNames(el)[0]).toBe("Known");
			}
			expect(el.querySelectorAll(".disk-row time")).toHaveLength(2);
			expect(el.textContent).not.toContain("Invalid Date");
		});

		it("keeps history headings and Project/Reset usable without live sessions, including a saved Started preference", () => {
			setFleetSort({ key: "started", direction: "asc" });
			const { el } = fixture(
				[],
				[
					{ ...disk("Alpha", "/a", 1), modified: date(3) },
					{ ...disk("Beta", "/a", 2), modified: date(2) },
					{ ...disk("Zulu", "/z", 3), modified: date(1) },
				],
			);
			expect(el.querySelector(".live-sessions")).toBeNull();
			expect(
				[...el.querySelectorAll(".fleet-sort-header")].map((button) => button.getAttribute("data-sort-key")).sort(),
			).toEqual(["activity", "created", "name", "path"]);
			const note = el.querySelector<HTMLElement>(".fleet-history-note")!;
			expect(note.textContent).toContain("live sessions only");
			expect(note.classList.contains("fleet-visually-hidden")).toBe(false);
			expect(note.closest('[hidden], [aria-hidden="true"]')).toBeNull();
			expect(diskNames(el)).toEqual(["Alpha", "Beta", "Zulu"]);
			expect(el.querySelector("thead th[aria-sort]")).toBeNull();
			header(el, "created").click();
			expect(diskNames(el)).toEqual(["Zulu", "Beta", "Alpha"]);
			expect(el.querySelector(".fleet-history-note")).toBeNull();
			header(el, "created").click();
			expect(diskNames(el)).toEqual(["Alpha", "Beta", "Zulu"]);
			header(el, "path").click();
			expect([...el.querySelectorAll(".group-head h3")].map((heading) => heading.textContent)).toEqual(["/a", "/z"]);
			header(el, "path").click();
			expect([...el.querySelectorAll(".group-head h3")].map((heading) => heading.textContent)).toEqual(["/z", "/a"]);
			const reset = el.querySelector<HTMLButtonElement>('.fleet-sort-reset[aria-label="Reset Fleet sorting"]')!;
			expect(reset.disabled).toBe(false);
			reset.click();
			expect(reset.disabled).toBe(true);
			expect(diskNames(el)).toEqual(["Alpha", "Beta", "Zulu"]);
		});

		it("sorts Started only on live cards and explains unchanged history in either direction", () => {
			const old = { ...runtimeInfo("old", "/a"), createdAt: date(1) };
			const recent = { ...runtimeInfo("recent", "/z"), createdAt: date(3) };
			const { el } = fixture([old, recent], [disk("Alpha", "/a", 1), disk("Zulu", "/z", 2)]);
			for (const expected of [
				["recent", "old"],
				["old", "recent"],
			]) {
				header(el, "started").click();
				expect(names(el)).toEqual(expected);
				expect(diskNames(el)).toEqual(["Zulu", "Alpha"]);
				expect(el.querySelector(".fleet-history-note")?.textContent).toContain("Past sessions stay newest first");
				expect(el.querySelector("thead th[aria-sort]")).toBeNull();
				expect(el.querySelector(".past-sessions .fleet-sort-header[aria-pressed='true']")).toBeNull();
			}
			el.querySelector<HTMLButtonElement>(".fleet-sort-reset")!.click();
			expect(el.querySelector(".fleet-history-note")).toBeNull();
		});

		it("distinguishes original creation from runtime start and updates when inventory arrives", () => {
			const old = runtimeInfo("old", "/z");
			old.createdAt = date(30);
			old.state.sessionFile = "/sessions/old.jsonl";
			const recent = runtimeInfo("recent", "/a");
			recent.createdAt = date(1);
			recent.state.sessionFile = "/sessions/recent.jsonl";
			const { el, setFleet } = fixture([old, recent], [disk("old", "/original", 2)]);
			header(el, "created").click();
			header(el, "created").click(); // oldest original creation first
			expect(names(el)).toEqual(["old", "recent"]); // unknown remains last, not runtime-start substitution
			expect(el.querySelector("#fleet-sort-help")?.textContent).toContain("Unknown dates");
			// Sighted users see why the card is last, not only screen-reader help.
			expect(el.querySelector(".live-sessions .fleet-live-note")?.textContent).toBe(
				"1 live session has no known creation date yet, so it is listed last.",
			);
			setFleet({ runtimes: [old, recent], diskSessions: [disk("old", "/original", 2), disk("recent", "/a", 1)] });
			expect(names(el)).toEqual(["recent", "old"]);
			expect(el.querySelector(".fleet-live-note")).toBeNull();
			header(el, "started").click();
			header(el, "started").click(); // oldest runtime start first
			expect(names(el)).toEqual(["recent", "old"]);
			expect(el.querySelector("#fleet-sort-help")?.textContent).toContain(
				"Past sessions keep their default newest-first",
			);
			header(el, "created").click(); // newest original first: the opposite of newest runtime first
			expect(names(el)).toEqual(["old", "recent"]);
		});

		it("explains every unknown live creation date only while Session created is selected", () => {
			const runtimes = ["a", "b", "c"].map((key) => runtimeInfo(key, `/${key}`));
			const { el } = fixture(runtimes, []);
			expect(el.querySelector(".fleet-live-note")).toBeNull(); // Default needs no creation date
			header(el, "created").click();
			expect(el.querySelector(".fleet-live-note")?.textContent).toBe(
				"3 live sessions have no known creation date yet, so they are listed last.",
			);
			header(el, "name").click();
			expect(el.querySelector(".fleet-live-note")).toBeNull();
		});

		it("sorts full groups before truncation and preserves group DOM, expansion and focus across movement", async () => {
			const entries = [
				disk("Z", "/a", 6),
				disk("Y", "/a", 5),
				disk("X", "/a", 4),
				disk("A", "/a", 1),
				disk("B", "/b", 3),
			];
			const { el } = fixture([], entries);
			const group = el.querySelector<HTMLElement>(".project-group")!;
			expect(group.querySelectorAll(".disk-row")).toHaveLength(3);
			header(el, "name").click();
			expect([...group.querySelectorAll(".disk-row .name")].map((n) => n.textContent)).toEqual(["A", "X", "Y"]);
			group.querySelector<HTMLButtonElement>(".disk-more")!.click();
			expect(group.querySelectorAll(".disk-row")).toHaveLength(4);
			const toggle = group.querySelector<HTMLButtonElement>(".disk-more")!;
			toggle.focus();
			setFleetSort({ key: "path", direction: "desc" });
			expect([...el.querySelectorAll(".group-head h3")].map((n) => n.textContent)).toEqual(["/b", "/a"]);
			expect(el.querySelectorAll(".project-group")[1]).toBe(group);
			expect(group.querySelectorAll(".disk-row")).toHaveLength(4);
			await Promise.resolve(); // focus is restored after DOM reconciliation
			expect(document.activeElement).toBe(toggle);
		});

		it.each(["resume", "delete"])(
			"retains a surviving row's %s action focus across fresh metadata replacement and reorder",
			async (action) => {
				const entries = [
					disk("Alpha", "/a", 4),
					disk("Beta", "/a", 3),
					disk("Gamma", "/a", 2),
					disk("Target", "/a", 1),
					disk("Other", "/b", 5),
				];
				const { el, setFleet } = fixture([], entries);
				header(el, "activity").click();
				const group = [...el.querySelectorAll<HTMLElement>(".project-group")].find(
					(candidate) => candidate.querySelector(".group-head h3")?.textContent === "/a",
				)!;
				group.querySelector<HTMLButtonElement>(".disk-more")!.click(); // keep the target mounted even outside the three-row preview
				const row = [...group.querySelectorAll(".disk-row")].find(
					(candidate) => candidate.querySelector(".name")?.textContent === "Target",
				)!;
				const button = [...row.querySelectorAll<HTMLButtonElement>(".actions button")].find(
					(candidate) => candidate.textContent === action,
				)!;
				button.focus();
				expect(document.activeElement).toBe(button);
				const refreshed = entries.map((session) => ({
					...session,
					...(session.id === "Target" ? { name: "Target refreshed", modified: date(10), messageCount: 42 } : {}),
				}));
				setFleet({ runtimes: [], diskSessions: refreshed });
				await Promise.resolve();
				expect(el.querySelector(".project-group")).toBe(group);
				expect(group.querySelector(".disk-row")).toBe(row);
				expect(group.querySelectorAll(".disk-row")).toHaveLength(4);
				expect(row.querySelector(".name")?.textContent).toBe("Target refreshed");
				expect(row.querySelector(".disk-messages")?.textContent).toBe("42");
				expect(row.querySelector<HTMLTimeElement>(".disk-activity time")?.dateTime).toBe(date(10));
				expect(
					[...row.querySelectorAll(".actions button")].find((candidate) => candidate.textContent === action),
				).toBe(button);
				expect(button.isConnected).toBe(true);
				expect(document.activeElement).toBe(button);
				header(el, "activity").click(); // reverse without replacing the expanded, still-visible target row
				await Promise.resolve();
				expect([...group.querySelectorAll(".disk-row")].at(-1)).toBe(row);
				expect(document.activeElement).toBe(button);
			},
		);

		it("never restores focus over a deliberate new focus target or after the Fleet is unmounted", async () => {
			const store = {
				...makeStore(),
				fleet: () => ({ runtimes: [runtimeInfo("a", "/a"), runtimeInfo("b", "/b")], diskSessions: [] }),
			};
			const { container, dispose } = mountDisposable(() => <FleetScreen store={store} />);
			try {
				const first = container.querySelector<HTMLButtonElement>(".session-card .btn-primary")!;
				first.focus();
				setFleetSort({ key: "path", direction: "desc" });
				const sort = header(container, "path");
				sort.focus();
				await Promise.resolve();
				expect(document.activeElement).toBe(sort);
				first.focus();
				setFleetSort(DEFAULT_FLEET_SORT);
				dispose();
				await Promise.resolve();
				expect(document.activeElement).not.toBe(first);
				expect(first.isConnected).toBe(false);
			} finally {
				dispose();
				container.remove();
			}
		});

		it("keeps the explicit historical-directory chooser bound to its sorted session", async () => {
			const moved = { ...disk("Zulu", "/gone/z", 3), cwdAvailable: false };
			const { el } = fixture([], [disk("Alpha", "/a", 1), moved]);
			header(el, "name").click();
			header(el, "name").click();
			vi.mocked(api.createRuntime).mockClear();
			el.querySelector<HTMLButtonElement>(".disk-row .btn")!.click();
			expect(el.querySelector(".resume-historical-cwd")?.textContent).toBe("/gone/z");
			expect(api.createRuntime).not.toHaveBeenCalled();
			header(el, "name").click();
			const input = el.querySelector<HTMLInputElement>("#resume-runtime-cwd")!;
			input.value = "/replacement";
			input.dispatchEvent(new InputEvent("input", { bubbles: true }));
			el.querySelector<HTMLButtonElement>(".resume-session-modal .btn-primary")!.click();
			await vi.waitFor(() =>
				expect(api.createRuntime).toHaveBeenCalledWith("/replacement", { sessionPath: "/sessions/Zulu.jsonl" }),
			);
			expect(moved.cwd).toBe("/gone/z");
		});

		it("applies live activity/name snapshots and membership without changing Default or losing card identity", async () => {
			const a = runtimeInfo("a", "/a");
			a.state.sessionName = "Alpha";
			a.lastActivity = date(1);
			const b = runtimeInfo("b", "/b");
			b.state.sessionName = "Beta";
			b.lastActivity = date(2);
			vi.mocked(api.fleet).mockResolvedValueOnce({ runtimes: [b, a], diskSessions: [] });
			let handlers: EventStreamHandlers | undefined;
			vi.mocked(connectEvents).mockImplementation((next) => {
				handlers = next;
				return () => {};
			});
			const store = makeStore();
			await store.start();
			const el = mount(() => <FleetScreen store={store} />);
			let seq = 0;
			const snapshot = (runtimes: RuntimeInfoDto[]) =>
				handlers!.onEnvelope!({ seq: ++seq, key: "", event: { type: "fleet_snapshot", runtimes } });
			try {
				const openA = el.querySelector<HTMLButtonElement>(".session-card .btn-primary")!;
				snapshot([{ ...b, lastActivity: date(30), needsAttention: true }, { ...a }]);
				expect(names(el)).toEqual(["Alpha", "Beta"]);
				header(el, "activity").click();
				expect(names(el)).toEqual(["Beta", "Alpha"]);
				expect(el.querySelectorAll(".session-card .btn-primary")[1]).toBe(openA);
				snapshot([
					{ ...a, lastActivity: date(31) },
					{ ...b, lastActivity: date(30) },
				]);
				expect(names(el)).toEqual(["Alpha", "Beta"]);
				header(el, "name").click();
				handlers!.onEnvelope!({ seq: ++seq, key: "a", event: { type: "session_name_changed", name: "Zulu" } });
				expect(names(el)).toEqual(["Beta", "Zulu"]);
				const c = runtimeInfo("c", "/c");
				c.state.sessionName = "Charlie";
				snapshot([b, c]);
				expect(names(el)).toEqual(["Beta", "Charlie"]);
			} finally {
				store.stop();
			}
		});

		it("keeps action and confirmation identities correct when the selected order changes", async () => {
			const entries = [disk("Zulu", "/historical/z", 3), disk("Alpha", "/historical/a", 1)];
			const { el, store } = fixture([runtimeInfo("b", "/b"), runtimeInfo("a", "/a")], entries);
			header(el, "name").click();
			header(el, "name").click();
			el.querySelector<HTMLButtonElement>(".session-card .btn-primary")!.click();
			expect(store.navigate).toHaveBeenCalledWith({ screen: "session", key: "b" });
			el.querySelector<HTMLButtonElement>(".session-card .btn-danger")!.click();
			await Promise.resolve();
			expect(api.stopRuntime).toHaveBeenCalledWith("b");
			el.querySelector<HTMLButtonElement>(".disk-row .btn")!.click();
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(api.createRuntime).toHaveBeenCalledWith("/historical/z", { sessionPath: "/sessions/Zulu.jsonl" });
			el.querySelector<HTMLButtonElement>(".disk-row .btn-danger")!.click();
			header(el, "name").click();
			el.querySelector<HTMLButtonElement>(".modal .btn-danger")!.click();
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(api.deleteSession).toHaveBeenCalledWith("/sessions/Zulu.jsonl");
			expect(store.refreshDiskSessions).toHaveBeenCalled();
		});

		it.each(FLEET_SORT_OPTIONS.map(({ key }) => key))(
			"leaves session/subagent sidebars stable with Fleet preference %s",
			(key) => {
				setFleetSort({ key, direction: "desc" });
				const a = runtimeInfo("a", "/a");
				a.state.sessionName = "Zulu";
				const b = runtimeInfo("b", "/b");
				b.state.sessionName = "Alpha";
				b.lastActivity = date(30);
				const store = {
					...makeStore(),
					fleet: () => ({ runtimes: [b, a, runtimeInfo("current", "/current")], diskSessions: [] }),
					hydrateSession: vi.fn(async () => {}),
				};
				const el = mount(() => <SessionScreen store={store} sessionKey="current" />);
				expect([...el.querySelectorAll(".fleet-sidebar-entry .name")].map((e) => e.textContent)).toEqual([
					"Zulu",
					"Alpha",
				]);
				const sub = mount(() => <SubagentScreen store={store} sessionKey="current" agentId="bg1" />);
				expect([...sub.querySelectorAll(".fleet-sidebar-entry .name")].map((e) => e.textContent)).toEqual([
					"Zulu",
					"Alpha",
				]);
			},
		);
	});

	it("groups /tmp sessions under a single fleet project", () => {
		expect(fleetGroupKey("/tmp")).toBe("/tmp");
		expect(fleetGroupKey("/tmp/x")).toBe("/tmp");
		expect(fleetGroupKey("/tmp/x/y")).toBe("/tmp");
		expect(fleetGroupKey("/home/u/proj")).toBe("/home/u/proj");

		const store = makeStore() as any;
		const liveSession = createSessionViewState("a");
		liveSession.sessionName = "live fleet name";
		const runtime = (key: string, cwd: string) => ({
			key,
			cwd,
			state: {
				sessionId: key,
				thinkingLevel: "off",
				isStreaming: false,
				isCompacting: false,
				steeringMode: "all",
				followUpMode: "all",
				autoCompactionEnabled: true,
				messageCount: 1,
				pendingMessageCount: 0,
				model: { provider: "github-copilot", id: "claude-fable-5" },
			},
			stats: { tokensTotal: 1545, cost: 0.42, subagentCost: 0.17 },
			backgroundAgents: [],
			needsAttention: false,
			createdAt: new Date().toISOString(),
			lastActivity: new Date().toISOString(),
		});
		const diskSession = (id: string, cwd: string) => ({
			path: `/sessions/${id}.jsonl`,
			id,
			cwd,
			name: `disk ${id}`,
			created: new Date().toISOString(),
			modified: new Date().toISOString(),
			messageCount: 3,
			firstMessage: "hello",
		});
		const fakeStore = {
			...store,
			sessions: { a: liveSession },
			fleet: () => ({
				runtimes: [runtime("a", "/tmp/a"), runtime("b", "/tmp/b")],
				diskSessions: [diskSession("d1", "/tmp/x"), diskSession("d2", "/tmp/y")],
			}),
		};
		const el = mount(() => <FleetScreen store={fakeStore} />);

		// Live cards are one flat grid (no project group headers); each card
		// carries its own real cwd.
		expect(el.querySelectorAll(".session-card")).toHaveLength(2);
		const cardProjects = [...el.querySelectorAll(".session-card .session-project")].map((node) => node.textContent);
		expect(cardProjects).toEqual(["/tmp/a", "/tmp/b"]);
		// Past sessions bundle /tmp/* into a single group.
		const headers = [...el.querySelectorAll(".group-head h3")].map((node) => node.textContent);
		expect(headers).toEqual(["/tmp"]);
		expect(el.textContent).toContain("github-copilot/claude-fable-5");
		expect(el.textContent).toContain("$0.42 + $0.17 subs");
		expect(el.textContent).toContain("live fleet name");
	});

	it("fleet stop stays absent when its runtime_removed SSE echo arrives", async () => {
		const runtime = runtimeInfo("stop-from-fleet");
		vi.mocked(api.fleet).mockResolvedValueOnce({ runtimes: [runtime], diskSessions: [] });
		let handlers: EventStreamHandlers | undefined;
		vi.mocked(connectEvents).mockImplementation((next) => {
			handlers = next;
			return () => {};
		});
		const store = makeStore();
		await store.start();
		handlers?.onEnvelope({ seq: 1, key: runtime.key, event: { type: "agent_start" } });
		expect(store.sessions[runtime.key]).toBeDefined();
		const el = mount(() => <FleetScreen store={store} />);
		vi.mocked(api.stopRuntime).mockClear();
		vi.mocked(api.sessions).mockClear();
		vi.mocked(api.fleet).mockClear();

		(el.querySelector(".session-card .btn-danger") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.stopRuntime).toHaveBeenCalledOnce();
		expect(api.stopRuntime).toHaveBeenCalledWith(runtime.key);
		expect(store.fleet().runtimes).toEqual([]);
		expect(store.sessions[runtime.key]).toBeUndefined();
		expect(api.sessions).toHaveBeenCalledOnce();
		expect(api.fleet).not.toHaveBeenCalled();

		// The direct response wins first; its later SSE echo must take the
		// idempotent branch rather than scanning inventory again.
		handlers?.onEnvelope({ seq: 2, key: runtime.key, event: { type: "runtime_removed" } });
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(store.fleet().runtimes).toEqual([]);
		expect(store.sessions[runtime.key]).toBeUndefined();
		expect(api.sessions).toHaveBeenCalledOnce();
		expect(api.fleet).not.toHaveBeenCalled();
	});

	it("session chrome shows the raw historical cwd when its canonical target matches runtime cwd", async () => {
		const runtime = runtimeInfo("moved-session");
		runtime.cwd = "/new/project";
		runtime.state.sessionFile = "/sessions/moved.jsonl";
		vi.mocked(api.fleet).mockResolvedValueOnce({
			runtimes: [runtime],
			diskSessions: [
				{
					path: "/sessions/moved.jsonl",
					id: "moved",
					cwd: "/old/project",
					cwdAvailable: true,
					resolvedCwd: "/new/project",
					created: new Date().toISOString(),
					modified: new Date().toISOString(),
					messageCount: 2,
					firstMessage: "hello",
				},
			],
		});
		vi.mocked(api.hydrate).mockResolvedValueOnce({
			key: runtime.key,
			state: runtime.state,
			messages: [],
			backgroundAgents: [],
			barrierSeq: 0,
		});
		const store = makeStore();
		await store.start();
		const el = mount(() => <SessionScreen store={store} sessionKey={runtime.key} />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.querySelector(".session-bar .project")?.textContent).toBe("/new/project");
		expect(el.querySelector(".session-info-bar .historical-cwd")?.textContent).toContain("/old/project");
	});

	it("session stop keeps a closed read-only transcript snapshot on the current route", async () => {
		const runtime = runtimeInfo("stop-from-session");
		runtime.state.sessionFile = "/sessions/stop-from-session.jsonl";
		vi.mocked(api.fleet).mockResolvedValueOnce({ runtimes: [runtime], diskSessions: [] });
		vi.mocked(api.hydrate).mockResolvedValueOnce({
			key: runtime.key,
			state: runtime.state,
			messages: [{ role: "assistant", content: [{ type: "text", text: "retained after stop" }] }],
			backgroundAgents: [],
			barrierSeq: 0,
		});
		const store = makeStore();
		await store.start();
		store.navigate({ screen: "session", key: runtime.key });
		const routeBeforeStop = window.location.hash;
		const el = mount(() => <SessionScreen store={store} sessionKey={runtime.key} />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(el.textContent).toContain("retained after stop");
		vi.mocked(api.stopRuntime).mockClear();
		vi.mocked(api.sessions).mockClear();
		vi.mocked(api.fleet).mockClear();

		(el.querySelector(".session-bar .session-controls .switcher:last-child") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		const stop = [...el.querySelectorAll("button")].find((button) => button.textContent === "stop runtime");
		(stop as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.stopRuntime).toHaveBeenCalledWith(runtime.key);
		expect(store.fleet().runtimes).toEqual([]);
		expect(store.sessions[runtime.key]?.closed).toMatchObject({
			cwd: runtime.cwd,
			sessionFile: runtime.state.sessionFile,
		});
		expect(store.sessions[runtime.key]?.entries).not.toHaveLength(0);
		expect(api.sessions).toHaveBeenCalledOnce();
		expect(api.fleet).not.toHaveBeenCalled();
		expect(window.location.hash).toBe(routeBeforeStop);
		expect(el.textContent).toContain("retained after stop");
		expect(el.querySelector('[data-banner-key="closed"]')?.textContent).toContain("Resume session");
		expect(el.querySelector('[data-banner-key="closed"]')?.textContent).toContain("Choose directory");
		expect(el.querySelector('[data-banner-key="closed"]')?.textContent).toContain("Return to fleet");
		expect(el.textContent).toContain("transcript is read-only");
		expect(el.querySelector(".composer")).toBeNull();
		expect(el.querySelector("textarea")).toBeNull();
		expect(el.querySelector(".session-bar .session-controls")).toBeNull();
		expect(el.querySelector(".status-line")).toBeNull();
	});

	it("closed parent-session chooser submits the selected cwd and closes after success", async () => {
		const store = makeStore() as any;
		const session = populatedSession("closed-parent-chooser");
		session.closed = { cwd: "/missing/project", sessionFile: "/sessions/closed-parent.jsonl" };
		const resumeClosedSession = vi.fn(async () => {});
		const fakeStore = {
			...store,
			sessions: { "closed-parent-chooser": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
			resumeClosedSession,
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="closed-parent-chooser" />);

		const choose = [...el.querySelectorAll('[data-banner-key="closed"] button')].find((button) =>
			button.textContent?.includes("Choose directory"),
		) as HTMLButtonElement;
		choose.click();
		const input = el.querySelector("#resume-runtime-cwd") as HTMLInputElement;
		input.value = "/replacement/project";
		input.dispatchEvent(new InputEvent("input", { bubbles: true }));
		const submit = [...el.querySelectorAll(".modal-actions button")].find(
			(button) => button.textContent === "resume session",
		) as HTMLButtonElement;
		submit.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(resumeClosedSession).toHaveBeenCalledWith("closed-parent-chooser", "/replacement/project");
		expect(el.querySelector(".resume-session-modal")).toBeNull();
	});

	it("fleet re-resolves the historical cwd when resuming a disk session", async () => {
		const store = makeStore() as any;
		const refreshDiskSessions = vi.fn(async () => {});
		const upsertRuntime = vi.fn();
		const navigate = vi.fn();
		const fakeStore = {
			...store,
			refreshDiskSessions,
			upsertRuntime,
			navigate,
			fleet: () => ({
				runtimes: [],
				diskSessions: [
					{
						path: "/sessions/resume.jsonl",
						id: "resume",
						cwd: "/historical/repo",
						cwdAvailable: true,
						resolvedCwd: "/repo",
						name: "resume me",
						created: new Date().toISOString(),
						modified: new Date().toISOString(),
						messageCount: 3,
						firstMessage: "hello",
					},
				],
			}),
		};
		const el = mount(() => <FleetScreen store={fakeStore} />);
		vi.mocked(api.fleet).mockClear();
		(el.querySelector(".disk-row .actions .btn") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.createRuntime).toHaveBeenCalledWith("/historical/repo", {
			sessionPath: "/sessions/resume.jsonl",
		});
		expect(upsertRuntime).toHaveBeenCalledWith(expect.objectContaining({ key: "new-key" }));
		expect(refreshDiskSessions).toHaveBeenCalled();
		expect(vi.mocked(api.fleet)).not.toHaveBeenCalled();
		expect(navigate).toHaveBeenCalledWith({ screen: "session", key: "new-key" });
	});

	it("fleet runs only one resume request per session while creation is pending", async () => {
		const store = makeStore() as any;
		const navigate = vi.fn();
		const resumedRuntime = runtimeInfo("single-flight-runtime");
		let resolveCreate!: (runtime: RuntimeInfoDto) => void;
		vi.mocked(api.createRuntime).mockImplementationOnce(
			() =>
				new Promise<RuntimeInfoDto>((resolve) => {
					resolveCreate = resolve;
				}),
		);
		vi.mocked(api.createRuntime).mockClear();
		const fakeStore = {
			...store,
			navigate,
			fleet: () => ({
				runtimes: [],
				diskSessions: [
					{
						path: "/sessions/single-flight.jsonl",
						id: "single-flight",
						cwd: "/historical/repo",
						cwdAvailable: true,
						resolvedCwd: "/cached/repo",
						created: new Date().toISOString(),
						modified: new Date().toISOString(),
						messageCount: 3,
						firstMessage: "hello",
					},
				],
			}),
		};
		const el = mount(() => <FleetScreen store={fakeStore} />);
		const resumeButton = el.querySelector(".disk-row .actions .btn") as HTMLButtonElement;

		resumeButton.click();
		resumeButton.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(api.createRuntime).toHaveBeenCalledOnce();
		expect(api.createRuntime).toHaveBeenCalledWith("/historical/repo", {
			sessionPath: "/sessions/single-flight.jsonl",
		});

		resolveCreate(resumedRuntime);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(navigate).toHaveBeenCalledOnce();
	});

	it("fleet opens the directory chooser if a previously valid cwd disappears before resume", async () => {
		const store = makeStore() as any;
		const session = {
			path: "/sessions/raced.jsonl",
			id: "raced",
			cwd: "/removed/project",
			cwdAvailable: true,
			resolvedCwd: "/removed/project",
			created: new Date().toISOString(),
			modified: new Date().toISOString(),
			messageCount: 3,
			firstMessage: "hello",
		};
		const fakeStore = {
			...store,
			fleet: () => ({ runtimes: [], diskSessions: [session] }),
		};
		vi.mocked(api.createRuntime).mockRejectedValueOnce(
			Object.assign(new Error("Path does not exist"), { status: 404 }),
		);
		const el = mount(() => <FleetScreen store={fakeStore} />);

		(el.querySelector(".disk-row .actions .btn") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.querySelector(".resume-session-modal")).not.toBeNull();
		expect(el.textContent).toContain("The original working directory is unavailable");
	});

	it("fleet treats fallback runtime creation as success when inventory refresh fails", async () => {
		const store = makeStore() as any;
		const refreshDiskSessions = vi.fn(async () => {
			throw new Error("inventory unavailable");
		});
		const upsertRuntime = vi.fn();
		const navigate = vi.fn();
		const live = runtimeInfo("available-project");
		live.cwd = "/available/project";
		const unavailableSession = {
			path: "/sessions/moved.jsonl",
			id: "moved",
			cwd: "/old/host/project",
			cwdAvailable: false,
			name: "moved session",
			created: new Date().toISOString(),
			modified: new Date().toISOString(),
			messageCount: 3,
			firstMessage: "hello",
		};
		const fakeStore = {
			...store,
			refreshDiskSessions,
			upsertRuntime,
			navigate,
			fleet: () => ({ runtimes: [live], diskSessions: [unavailableSession] }),
		};
		const el = mount(() => <FleetScreen store={fakeStore} />);
		vi.mocked(api.createRuntime).mockClear();

		(el.querySelector(".disk-row .actions .btn") as HTMLButtonElement).click();
		expect(api.createRuntime).not.toHaveBeenCalled();
		expect(el.textContent).toContain("The original working directory is unavailable");
		expect(el.textContent).toContain("/old/host/project");
		expect(el.querySelector(".project-group .group-head .btn")).toBeNull();

		const availableChoice = [...el.querySelectorAll(".recent-projects button")].find(
			(button) => button.textContent === "/available/project",
		) as HTMLButtonElement;
		availableChoice.click();
		const submit = [...el.querySelectorAll(".modal-actions button")].find(
			(button) => button.textContent === "resume session",
		) as HTMLButtonElement;
		vi.mocked(api.createRuntime).mockRejectedValueOnce(new Error("Not a directory: /available/project"));
		submit.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(el.querySelector(".resume-session-modal")).not.toBeNull();
		expect(el.querySelector('[role="alert"]')?.textContent).toContain("Not a directory");
		expect((el.querySelector("#resume-runtime-cwd") as HTMLInputElement).value).toBe("/available/project");
		expect(navigate).not.toHaveBeenCalled();

		submit.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.createRuntime).toHaveBeenLastCalledWith("/available/project", {
			sessionPath: "/sessions/moved.jsonl",
		});
		expect(upsertRuntime).toHaveBeenCalledWith(expect.objectContaining({ key: "new-key" }));
		expect(refreshDiskSessions).toHaveBeenCalled();
		expect(navigate).toHaveBeenCalledWith({ screen: "session", key: "new-key" });
		expect(el.querySelector(".resume-session-modal")).toBeNull();
	});

	it("fleet keeps a pending fallback chooser mounted and blocks another submission", async () => {
		const store = makeStore() as any;
		const resumedRuntime = runtimeInfo("pending-fallback-runtime");
		let resolveCreate!: (runtime: RuntimeInfoDto) => void;
		vi.mocked(api.createRuntime).mockImplementationOnce(
			() =>
				new Promise<RuntimeInfoDto>((resolve) => {
					resolveCreate = resolve;
				}),
		);
		vi.mocked(api.createRuntime).mockClear();
		const unavailableSession = {
			path: "/sessions/pending.jsonl",
			id: "pending",
			cwd: "/missing/project",
			cwdAvailable: false,
			created: new Date().toISOString(),
			modified: new Date().toISOString(),
			messageCount: 3,
			firstMessage: "hello",
		};
		const fakeStore = {
			...store,
			fleet: () => ({ runtimes: [], diskSessions: [unavailableSession] }),
		};
		const el = mount(() => <FleetScreen store={fakeStore} />);
		(el.querySelector(".disk-row .actions .btn") as HTMLButtonElement).click();
		const input = el.querySelector("#resume-runtime-cwd") as HTMLInputElement;
		input.value = "/replacement/project";
		input.dispatchEvent(new InputEvent("input", { bubbles: true }));
		const submit = [...el.querySelectorAll(".modal-actions button")].find(
			(button) => button.textContent === "resume session",
		) as HTMLButtonElement;
		submit.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		const backdrop = el.querySelector(".modal-backdrop") as HTMLElement;
		backdrop.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		backdrop.click();
		expect(el.querySelector(".resume-session-modal")).not.toBeNull();
		expect(submit.disabled).toBe(true);
		submit.click();
		expect(api.createRuntime).toHaveBeenCalledOnce();

		resolveCreate(resumedRuntime);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(el.querySelector(".resume-session-modal")).toBeNull();
	});

	it("fleet shows the raw historical cwd when its canonical target matches runtime cwd", () => {
		const store = makeStore() as any;
		const live = runtimeInfo("fallback-runtime");
		live.cwd = "/new/project";
		live.state.sessionFile = "/sessions/moved.jsonl";
		const fakeStore = {
			...store,
			fleet: () => ({
				runtimes: [live],
				diskSessions: [
					{
						path: "/sessions/moved.jsonl",
						id: "moved",
						cwd: "/old/project",
						cwdAvailable: true,
						resolvedCwd: "/new/project",
						created: new Date().toISOString(),
						modified: new Date().toISOString(),
						messageCount: 3,
						firstMessage: "hello",
					},
				],
			}),
		};
		const el = mount(() => <FleetScreen store={fakeStore} />);

		expect(el.querySelector(".session-project")?.textContent).toBe("/new/project");
		expect(el.querySelector(".session-card .historical-cwd")?.textContent).toContain("/old/project");
	});

	it("fleet deletes disk sessions and refreshes inventory", async () => {
		const store = makeStore() as any;
		const refreshDiskSessions = vi.fn(async () => {});
		const fakeStore = {
			...store,
			refreshDiskSessions,
			fleet: () => ({
				runtimes: [],
				diskSessions: [
					{
						path: "/sessions/delete.jsonl",
						id: "delete",
						cwd: "/repo",
						name: "delete me",
						created: new Date().toISOString(),
						modified: new Date().toISOString(),
						messageCount: 3,
						firstMessage: "hello",
					},
				],
			}),
		};
		const el = mount(() => <FleetScreen store={fakeStore} />);
		vi.mocked(api.fleet).mockClear();
		const rowButtons = [...el.querySelectorAll(".disk-row .actions .btn")] as HTMLButtonElement[];
		rowButtons.find((button) => button.textContent === "delete")?.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		const modalButtons = [...el.querySelectorAll(".modal .btn-danger")] as HTMLButtonElement[];
		modalButtons.at(-1)?.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.deleteSession).toHaveBeenCalledWith("/sessions/delete.jsonl");
		expect(refreshDiskSessions).toHaveBeenCalled();
		expect(vi.mocked(api.fleet)).not.toHaveBeenCalled();
	});

	describe("fleet past-session rename", () => {
		function pastSession(overrides: Partial<SessionInfoDto> = {}): SessionInfoDto {
			return {
				path: "/sessions/rename.jsonl",
				id: "rename",
				cwd: "/repo",
				name: "Old name",
				created: new Date().toISOString(),
				modified: new Date().toISOString(),
				messageCount: 4,
				firstMessage: "Please fix the login flow",
				...overrides,
			};
		}

		function renderFleet(sessions: SessionInfoDto[] = [pastSession()]) {
			const store = makeStore() as any;
			const refreshDiskSessions = vi.fn(async () => {});
			const el = mount(() => (
				<FleetScreen
					store={{ ...store, refreshDiskSessions, fleet: () => ({ runtimes: [], diskSessions: sessions }) }}
				/>
			));
			return { el, refreshDiskSessions };
		}

		function rowButton(el: HTMLElement, label: string, rowIndex = 0): HTMLButtonElement {
			const row = el.querySelectorAll(".disk-row")[rowIndex]!;
			return [...row.querySelectorAll<HTMLButtonElement>(".actions .btn")].find((b) => b.textContent === label)!;
		}

		function modalButton(el: HTMLElement, label: string): HTMLButtonElement {
			return [...el.querySelectorAll<HTMLButtonElement>(".rename-session-modal button")].find(
				(b) => b.textContent === label,
			)!;
		}

		function nameInput(el: HTMLElement): HTMLInputElement {
			return el.querySelector<HTMLInputElement>("#rename-session-name")!;
		}

		function typeName(el: HTMLElement, value: string): void {
			const input = nameInput(el);
			input.value = value;
			input.dispatchEvent(new InputEvent("input", { bubbles: true }));
		}

		const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

		it("offers resume, rename, and delete in that order on every past-session row", () => {
			const { el } = renderFleet([
				pastSession(),
				pastSession({ path: "/sessions/two.jsonl", id: "two", name: "Two" }),
			]);

			for (const row of el.querySelectorAll(".disk-row")) {
				expect([...row.querySelectorAll(".actions .btn")].map((b) => b.textContent)).toEqual([
					"resume",
					"rename",
					"delete",
				]);
			}
		});

		it("pre-fills the current name and renames with the trimmed value", async () => {
			const { el, refreshDiskSessions } = renderFleet();
			rowButton(el, "rename").click();

			expect(nameInput(el).value).toBe("Old name");
			typeName(el, "  New name  ");
			modalButton(el, "rename").click();
			await tick();

			expect(api.renameDiskSession).toHaveBeenCalledWith("/sessions/rename.jsonl", "New name");
			expect(refreshDiskSessions).toHaveBeenCalled();
			expect(el.querySelector(".rename-session-modal")).toBeNull();
		});

		it("starts unnamed sessions empty with the first message as a placeholder", () => {
			const { el } = renderFleet([pastSession({ name: undefined })]);
			rowButton(el, "rename").click();

			expect(nameInput(el).value).toBe("");
			expect(nameInput(el).placeholder).toBe("Please fix the login flow");
			expect(modalButton(el, "rename").disabled).toBe(true);
			typeName(el, "   ");
			expect(modalButton(el, "rename").disabled).toBe(true);
		});

		it("keeps the modal open with an alert when renaming fails", async () => {
			vi.mocked(api.renameDiskSession).mockRejectedValue(new Error("Session name was not saved"));
			const { el, refreshDiskSessions } = renderFleet();
			rowButton(el, "rename").click();
			typeName(el, "New name");
			modalButton(el, "rename").click();
			await tick();

			expect(el.querySelector(".rename-session-modal")).not.toBeNull();
			expect(el.querySelector('.rename-session-modal [role="alert"]')?.textContent).toBe(
				"Failed to rename session: Session name was not saved",
			);
			expect(refreshDiskSessions).not.toHaveBeenCalled();
		});

		it("auto-generate fills the input for this session and blocks a second request while busy", async () => {
			let resolveTitle: (value: { title: string }) => void = () => {};
			vi.mocked(api.generateSessionTitle).mockImplementation(
				() =>
					new Promise((resolve) => {
						resolveTitle = resolve;
					}),
			);
			const { el } = renderFleet();
			rowButton(el, "rename").click();

			modalButton(el, "auto-generate").click();
			await tick();
			expect(modalButton(el, "generating…").disabled).toBe(true);
			expect(modalButton(el, "rename").disabled).toBe(true);
			modalButton(el, "generating…").click();
			expect(api.generateSessionTitle).toHaveBeenCalledTimes(1);
			expect(vi.mocked(api.generateSessionTitle).mock.calls[0][0]).toBe("/sessions/rename.jsonl");

			resolveTitle({ title: "Fix login flow" });
			await tick();
			expect(nameInput(el).value).toBe("Fix login flow");
			expect(modalButton(el, "rename").disabled).toBe(false);
			expect(api.renameDiskSession).not.toHaveBeenCalled();
		});

		it("shows generation failures as an alert and keeps the typed name", async () => {
			vi.mocked(api.generateSessionTitle).mockRejectedValue(
				new Error("Tab title generation failed: no model is available (set a default model or tabTitle.model)"),
			);
			const { el } = renderFleet();
			rowButton(el, "rename").click();
			typeName(el, "Typed");

			modalButton(el, "auto-generate").click();
			await tick();

			expect(el.querySelector('.rename-session-modal [role="alert"]')?.textContent).toBe(
				"Failed to generate a title: Tab title generation failed: no model is available (set a default model or tabTitle.model)",
			);
			expect(nameInput(el).value).toBe("Typed");
		});

		it("drops a generated title that arrives after the modal closed", async () => {
			let resolveTitle: (value: { title: string }) => void = () => {};
			let signal: AbortSignal | undefined;
			vi.mocked(api.generateSessionTitle).mockImplementation((_path, abortSignal) => {
				signal = abortSignal;
				return new Promise((resolve) => {
					resolveTitle = resolve;
				});
			});
			// Fleet sorts by latest activity; pin the order instead of relying on Date.now() ties.
			const { el } = renderFleet([
				pastSession({ modified: "2026-01-02T00:00:00.000Z" }),
				pastSession({ path: "/sessions/two.jsonl", id: "two", name: "Two", modified: "2026-01-01T00:00:00.000Z" }),
			]);
			rowButton(el, "rename").click();
			modalButton(el, "auto-generate").click();
			await tick();

			modalButton(el, "cancel").click();
			expect(signal?.aborted).toBe(true);
			rowButton(el, "rename", 1).click();
			resolveTitle({ title: "Late title" });
			await tick();

			expect(nameInput(el).value).toBe("Two");
			expect(el.querySelector('.rename-session-modal [role="alert"]')).toBeNull();
		});

		it("shows delete failures in the confirmation instead of swallowing them", async () => {
			vi.mocked(api.deleteSession).mockRejectedValue(new Error("Cannot delete the currently active session"));
			const { el, refreshDiskSessions } = renderFleet();
			rowButton(el, "delete").click();
			el.querySelector<HTMLButtonElement>(".modal .btn-danger")!.click();
			await tick();

			expect(el.querySelector(".modal")).not.toBeNull();
			expect(el.querySelector('.modal [role="alert"]')?.textContent).toBe(
				"Failed to delete session: Cannot delete the currently active session",
			);
			expect(refreshDiskSessions).not.toHaveBeenCalled();
		});
	});

	it("fleet polls stats every 30 seconds without an immediate round and cleans up on unmount", async () => {
		vi.useFakeTimers();
		const store = makeStore() as any;
		const refreshFleetStats = vi.fn(async () => {});
		const { dispose } = mountDisposable(() => <FleetScreen store={{ ...store, refreshFleetStats }} />);

		expect(refreshFleetStats).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(refreshFleetStats).toHaveBeenCalledOnce();
		// The screen delegates overlap control to the store's shared request.
		await vi.advanceTimersByTimeAsync(30_000);
		expect(refreshFleetStats).toHaveBeenCalledTimes(2);
		dispose();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(refreshFleetStats).toHaveBeenCalledTimes(2);
	});

	it("fleet shows load and stats errors without clearing cards", () => {
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			fleet: () => ({
				runtimes: [
					{
						key: "live",
						cwd: "/repo",
						state: {
							sessionId: "live",
							thinkingLevel: "off",
							isStreaming: false,
							isCompacting: false,
							steeringMode: "all",
							followUpMode: "all",
							autoCompactionEnabled: true,
							messageCount: 0,
							pendingMessageCount: 0,
						},
						backgroundAgents: [],
						needsAttention: false,
						createdAt: new Date().toISOString(),
						lastActivity: new Date().toISOString(),
					},
				],
				diskSessions: [],
			}),
			fleetError: () => "server down",
			fleetStatsError: () => "stats down",
		};
		const el = mount(() => <FleetScreen store={fakeStore} />);
		expect(el.textContent).toContain("Fleet could not be loaded: server down");
		expect(el.textContent).toContain("Fleet stats could not be refreshed: stats down");
		expect(el.querySelectorAll(".session-card")).toHaveLength(1);
	});

	it("fleet shows live sessions first and collapses past sessions to three rows with an expand toggle", () => {
		const store = makeStore() as any;
		const diskSession = (id: string, modified: string) => ({
			path: `/sessions/${id}.jsonl`,
			id,
			cwd: "/repo",
			name: `disk ${id}`,
			created: modified,
			modified,
			messageCount: 3,
			firstMessage: "hello",
		});
		const fakeStore = {
			...store,
			sessions: {},
			fleet: () => ({
				runtimes: [
					{
						key: "live1",
						cwd: "/repo",
						state: {
							sessionId: "live1",
							thinkingLevel: "off",
							isStreaming: true,
							isCompacting: false,
							steeringMode: "all",
							followUpMode: "all",
							autoCompactionEnabled: true,
							messageCount: 1,
							pendingMessageCount: 0,
						},
						backgroundAgents: [],
						needsAttention: false,
						createdAt: new Date().toISOString(),
						lastActivity: new Date().toISOString(),
					},
				],
				diskSessions: [
					diskSession("d1", "2026-01-04T00:00:00Z"),
					diskSession("d2", "2026-01-03T00:00:00Z"),
					diskSession("d3", "2026-01-02T00:00:00Z"),
					diskSession("d4", "2026-01-01T00:00:00Z"),
				],
			}),
		};
		const el = mount(() => <FleetScreen store={fakeStore} />);

		// Live grid renders before the past-sessions section.
		const live = el.querySelector(".live-sessions");
		const past = el.querySelector(".past-sessions");
		expect(live).not.toBeNull();
		expect(past).not.toBeNull();
		expect(live!.compareDocumentPosition(past!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

		// Only 3 disk rows visible; the rest behind the expand toggle.
		expect(el.querySelectorAll(".disk-row")).toHaveLength(3);
		const toggle = el.querySelector(".disk-more") as HTMLButtonElement;
		expect(toggle.textContent).toContain("all 4 on disk");

		toggle.click();
		expect(el.querySelectorAll(".disk-row")).toHaveLength(4);
		expect((el.querySelector(".disk-more") as HTMLButtonElement).textContent).toContain("show fewer");
	});

	it("model selector groups by provider and marks the current same-id model", async () => {
		vi.mocked(api.models).mockResolvedValue({
			models: [
				{
					provider: "anthropic",
					id: "claude-fable-5",
					name: "Claude Fable",
					contextWindow: 200000,
					reasoning: true,
				},
				{
					provider: "github-copilot",
					id: "claude-fable-5",
					name: "Claude Fable",
					contextWindow: 200000,
					reasoning: true,
				},
			],
		});
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: { k1: createSessionViewState("k1") },
			fleet: () => ({
				runtimes: [
					{
						key: "k1",
						cwd: "/repo",
						state: {
							sessionId: "s1",
							thinkingLevel: "off",
							isStreaming: false,
							isCompacting: false,
							steeringMode: "all",
							followUpMode: "all",
							autoCompactionEnabled: true,
							messageCount: 0,
							pendingMessageCount: 0,
							model: { provider: "github-copilot", id: "claude-fable-5" },
						},
						backgroundAgents: [],
						needsAttention: false,
						createdAt: new Date().toISOString(),
						lastActivity: new Date().toISOString(),
					},
				],
				diskSessions: [],
			}),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k1" />);

		(el.querySelector(".model-switcher") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.querySelector(".modal")?.classList.contains("model-picker-modal")).toBe(true);
		const headers = [...el.querySelectorAll(".model-provider-heading")].map((node) => node.textContent);
		expect(headers).toEqual(["anthropic", "github-copilot"]);
		expect(el.querySelectorAll(".model-row")).toHaveLength(2);
		expect(el.querySelector(".model-row.current")?.textContent).toContain("github-copilot");
		expect(el.querySelector(".model-row.current")?.textContent).toContain("✓");
	});

	it("queued messages render as chips and restore text plus inline images to the composer", async () => {
		const urls = stubObjectUrls();
		vi.mocked(api.pending).mockResolvedValue({
			steering: ["steer one"],
			followUp: ["follow one"],
			steeringMessages: [{ text: "steer one", images: [{ data: "aGVsbG8=", mimeType: "image/png" }] }],
			followUpMessages: [{ text: "follow one" }],
		});
		vi.mocked(api.dequeue).mockResolvedValue({
			steering: ["steer one"],
			followUp: ["follow one"],
			steeringMessages: [{ text: "steer one", images: [{ data: "aGVsbG8=", mimeType: "image/png" }] }],
			followUpMessages: [{ text: "follow one" }],
		});
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: { queued: createSessionViewState("queued") },
			fleet: () => ({
				runtimes: [
					{
						key: "queued",
						cwd: "/repo",
						state: {
							sessionId: "s1",
							thinkingLevel: "off",
							isStreaming: false,
							isCompacting: false,
							steeringMode: "all",
							followUpMode: "all",
							autoCompactionEnabled: true,
							messageCount: 0,
							pendingMessageCount: 2,
						},
						backgroundAgents: [],
						needsAttention: false,
						createdAt: new Date().toISOString(),
						lastActivity: new Date().toISOString(),
					},
				],
				diskSessions: [],
			}),
			hydrateSession: async () => {},
			refreshFleet: vi.fn(async () => {}),
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="queued" />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(el.textContent).toContain("steer one");
		expect(el.textContent).toContain("follow one");
		vi.mocked(api.pending).mockClear();
		vi.mocked(api.dequeue).mockClear();

		[...el.querySelectorAll("button")].find((button) => button.textContent?.includes("restore"))?.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.pending).toHaveBeenCalledWith("queued");
		expect(api.dequeue).toHaveBeenCalledWith("queued");
		expect(vi.mocked(api.pending).mock.invocationCallOrder[0]!).toBeLessThan(
			vi.mocked(api.dequeue).mock.invocationCallOrder[0]!,
		);
		expect((el.querySelector("textarea") as HTMLTextAreaElement).value).toBe("steer one\n\nfollow one");
		expect(el.querySelector(".attachment-thumb img")?.getAttribute("src")).toBe("blob:mock-2");
		expect(urls.createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
		expect((urls.createObjectURL.mock.calls[0]?.[0] as Blob).size).toBe(5);
		expect((urls.createObjectURL.mock.calls[1]?.[0] as Blob).size).toBe(5);
		expect(urls.revokeObjectURL).toHaveBeenCalledWith("blob:mock-1");
	});

	it("restore rejects queued images over the aggregate cap without dequeuing", async () => {
		const urls = stubObjectUrls();
		const overBudgetQueuedImage = { data: "A".repeat(13 * 1024 * 1024), mimeType: "image/png" };
		vi.mocked(api.pending).mockResolvedValue({
			steering: ["oversized queued images"],
			followUp: [],
			steeringMessages: [
				{ text: "oversized queued images", images: [overBudgetQueuedImage, overBudgetQueuedImage] },
			],
			followUpMessages: [],
		});
		vi.mocked(api.dequeue).mockResolvedValue({ steering: [], followUp: [] });
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: { queued: createSessionViewState("queued") },
			fleet: () => ({
				runtimes: [
					{
						key: "queued",
						cwd: "/repo",
						state: {
							sessionId: "s1",
							thinkingLevel: "off",
							isStreaming: false,
							isCompacting: false,
							steeringMode: "all",
							followUpMode: "all",
							autoCompactionEnabled: true,
							messageCount: 0,
							pendingMessageCount: 1,
						},
						backgroundAgents: [],
						needsAttention: false,
						createdAt: new Date().toISOString(),
						lastActivity: new Date().toISOString(),
					},
				],
				diskSessions: [],
			}),
			hydrateSession: async () => {},
			refreshFleet: vi.fn(async () => {}),
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="queued" />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		vi.mocked(api.pending).mockClear();
		vi.mocked(api.dequeue).mockClear();

		[...el.querySelectorAll("button")].find((button) => button.textContent?.includes("restore"))?.click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain(`total inline images exceed ${maxTotalImageBytesLabel()}`);
		expect(el.querySelector(".attachment-thumb")).toBeNull();
		expect(urls.createObjectURL).toHaveBeenCalledTimes(2);
		expect(urls.revokeObjectURL).toHaveBeenCalledTimes(2);
		expect(urls.revokeObjectURL).toHaveBeenNthCalledWith(1, "blob:mock-1");
		expect(urls.revokeObjectURL).toHaveBeenNthCalledWith(2, "blob:mock-2");
		expect(api.dequeue).not.toHaveBeenCalled();
	});

	it("composer history recalls sent prompts with arrow keys", async () => {
		vi.mocked(api.prompt).mockClear();
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: { hist: createSessionViewState("hist") },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="hist" />);
		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
		textarea.value = "first prompt";
		textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
		textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.prompt).toHaveBeenCalledWith("hist", "first prompt");
		expect(textarea.value).toBe("");

		textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
		expect(textarea.value).toBe("first prompt");
		textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
		expect(textarea.value).toBe("");
	});

	it("status dock contains only the retry and compaction stop controls", async () => {
		const store = makeStore() as any;
		const session = createSessionViewState("abort-status");
		session.statusEntries = [
			{ id: 101, key: "compaction", text: "compacting context…", tone: "info" },
			{ id: 102, key: "retry", text: "retrying", tone: "warning" },
		];
		const fakeStore = {
			...store,
			sessions: { "abort-status": session },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="abort-status" />);
		const statusLine = el.querySelector("footer.dock .status-line");
		const buttons = [...(statusLine?.querySelectorAll("button") ?? [])] as HTMLButtonElement[];
		expect(buttons.map((button) => button.textContent)).toEqual(["stop compaction", "stop retry"]);
		expect(statusLine?.textContent).not.toContain("compacting context");
		expect(statusLine?.textContent).not.toContain("retrying");

		buttons.find((button) => button.textContent === "stop compaction")?.click();
		buttons.find((button) => button.textContent === "stop retry")?.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.abortCompaction).toHaveBeenCalledWith("abort-status");
		expect(api.abortRetry).toHaveBeenCalledWith("abort-status");
	});

	it("transcript shows skill badges and copies raw user/assistant text", async () => {
		const writeText = vi.fn(async () => {});
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
		const el = mount(() => (
			<Transcript
				entries={[
					{ kind: "user", text: "/skill:review please" },
					{
						kind: "assistant",
						blocks: [
							{ kind: "thinking", text: "hidden" },
							{ kind: "text", text: "visible answer" },
						],
						streaming: false,
					},
				]}
			/>
		));
		expect(el.textContent).toContain("skill: review");
		const buttons = [...el.querySelectorAll(".entry-action")];
		(buttons[0] as HTMLButtonElement).click();
		(buttons[1] as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(writeText).toHaveBeenNthCalledWith(1, "/skill:review please");
		expect(writeText).toHaveBeenNthCalledWith(2, "visible answer");
	});

	it("bespoke tool cards render bash command lines and write bodies", () => {
		const el = mount(() => (
			<Transcript
				entries={[
					{
						kind: "tool",
						toolCallId: "b1",
						toolName: "bash",
						args: { command: "npm test" },
						status: "done",
						resultText: "passed",
						startedAt: Date.now(),
					},
					{
						kind: "tool",
						toolCallId: "w1",
						toolName: "write",
						args: { path: "/tmp/a.txt", content: "written body" },
						status: "done",
						resultText: "",
						startedAt: Date.now(),
					},
				]}
			/>
		));
		expect(el.querySelector(".tool-command")?.textContent).toContain("npm test");
		expect(el.textContent).toContain("passed");
		expect(el.textContent).toContain("written body");
	});

	it("bash tool output sticks to the bottom while streaming unless the user scrolls up", async () => {
		let scrollHeight = 300;
		const bashEntry = (resultText: string) => ({
			kind: "tool" as const,
			toolCallId: "b-stream",
			toolName: "bash",
			args: { command: "for i in {1..100}; do echo $i; done" },
			status: "running" as const,
			resultText,
			startedAt: Date.now(),
		});
		const entry = bashEntry("line 1");
		const [entries, setEntries] = createSignal([entry]);
		const el = mount(() => <Transcript entries={entries()} />);
		let pre = el.querySelector(".tool-result pre") as HTMLPreElement;
		const refreshPre = () => {
			pre = el.querySelector(".tool-result pre") as HTMLPreElement;
			Object.defineProperty(pre, "clientHeight", { configurable: true, value: 100 });
			Object.defineProperty(pre, "scrollHeight", { configurable: true, get: () => scrollHeight });
		};
		refreshPre();

		pre.scrollTop = 200;
		pre.dispatchEvent(new Event("scroll"));
		scrollHeight = 600;
		entry.resultText = "line 1\n".repeat(80);
		setEntries([entry]);
		refreshPre();
		await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
		expect(pre.scrollTop).toBe(600);

		pre.dispatchEvent(new WheelEvent("wheel", { deltaY: -20 }));
		pre.scrollTop = 100;
		pre.dispatchEvent(new Event("scroll"));
		scrollHeight = 900;
		entry.resultText = "line 1\n".repeat(120);
		setEntries([entry]);
		refreshPre();
		await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
		expect(pre.scrollTop).toBe(100);
	});

	it("bash tool output keeps following when output grows without a user scroll", async () => {
		let scrollHeight = 300;
		const bashEntry = (resultText: string) => ({
			kind: "tool" as const,
			toolCallId: "b-grow",
			toolName: "bash",
			args: { command: "for i in {1..100}; do echo $i; done" },
			status: "running" as const,
			resultText,
			startedAt: Date.now(),
		});
		const entry = bashEntry("line 1");
		const [entries, setEntries] = createSignal([entry]);
		const el = mount(() => <Transcript entries={entries()} />);
		let pre = el.querySelector(".tool-result pre") as HTMLPreElement;
		const refreshPre = () => {
			pre = el.querySelector(".tool-result pre") as HTMLPreElement;
			Object.defineProperty(pre, "clientHeight", { configurable: true, value: 100 });
			Object.defineProperty(pre, "scrollHeight", { configurable: true, get: () => scrollHeight });
		};
		refreshPre();

		// Parked at the bottom.
		pre.scrollTop = 200;
		pre.dispatchEvent(new Event("scroll"));

		// Output grows and a spurious scroll fires while not-at-bottom — must not
		// latch follow off.
		scrollHeight = 600;
		pre.dispatchEvent(new Event("scroll"));

		// Further streamed output pins back to the new bottom.
		scrollHeight = 900;
		entry.resultText = "line 1\n".repeat(120);
		setEntries([entry]);
		refreshPre();
		await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
		expect(pre.scrollTop).toBe(900);
	});

	it("fork modal rewinds to a selected user message and prefills the composer", async () => {
		vi.mocked(api.forkMessages).mockResolvedValue({
			messages: [{ entryId: "u1", text: "original prompt", role: "user" }],
		});
		vi.mocked(api.fork).mockResolvedValue({ text: "original prompt", cancelled: false });
		const store = makeStore() as any;
		const hydrateSession = vi.fn(async () => {});
		const refreshDiskSessions = vi.fn(async () => {});
		const fakeStore = {
			...store,
			sessions: { fork: createSessionViewState("fork") },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession,
			refreshDiskSessions,
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="fork" />);
		(el.querySelector(".session-bar .session-controls .switcher:last-child") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		[...el.querySelectorAll("button")].find((button) => button.textContent?.includes("fork"))?.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(el.textContent).toContain("original prompt");
		vi.mocked(api.fleet).mockClear();
		(el.querySelector(".fork-message") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.fork).toHaveBeenCalledWith("fork", "u1");
		expect(hydrateSession).toHaveBeenCalledWith("fork", expect.any(AbortSignal));
		expect(refreshDiskSessions).toHaveBeenCalledOnce();
		expect(api.fleet).not.toHaveBeenCalled();
		expect((el.querySelector("textarea") as HTMLTextAreaElement).value).toBe("original prompt");
	});

	it("fork modal forks at an assistant message without prefilling the composer", async () => {
		vi.mocked(api.forkMessages).mockResolvedValue({
			messages: [{ entryId: "a1", text: "the answer", role: "assistant" }],
		});
		// Assistant forks return empty re-ask text (branch already includes the answer).
		vi.mocked(api.fork).mockResolvedValue({ text: "", cancelled: false });
		const store = makeStore() as any;
		const hydrateSession = vi.fn(async () => {});
		const refreshDiskSessions = vi.fn(async () => {});
		const fakeStore = {
			...store,
			sessions: { forkasst: createSessionViewState("forkasst") },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession,
			refreshDiskSessions,
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="forkasst" />);
		// Pre-type a draft into the composer. The no-clobber guard in finishFork must
		// preserve it: an assistant fork returns text "" and must NOT wipe the draft.
		const composer = el.querySelector("textarea") as HTMLTextAreaElement;
		composer.value = "draft in progress";
		composer.dispatchEvent(new InputEvent("input", { bubbles: true }));
		(el.querySelector(".session-bar .session-controls .switcher:last-child") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		[...el.querySelectorAll("button")].find((button) => button.textContent?.includes("fork"))?.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		// The row is labeled by role.
		expect(el.querySelector(".fork-role")?.textContent).toBe("assistant");
		(el.querySelector(".fork-message") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.fork).toHaveBeenCalledWith("forkasst", "a1");
		expect(hydrateSession).toHaveBeenCalledWith("forkasst", expect.any(AbortSignal));
		expect(refreshDiskSessions).toHaveBeenCalledOnce();
		// No composer pre-fill AND no clobber: the user's in-progress draft survives
		// (assistant forks return "" and must not overwrite the composer).
		expect((el.querySelector("textarea") as HTMLTextAreaElement).value).toBe("draft in progress");
	});

	it("fork modal informs the user and stays open when a message fork is cancelled", async () => {
		vi.mocked(api.forkMessages).mockResolvedValue({
			messages: [{ entryId: "u1", text: "original prompt", role: "user" }],
		});
		// Extension veto → api.fork returns cancelled with no branch created.
		vi.mocked(api.fork).mockResolvedValue({ text: "", cancelled: true });
		const store = makeStore() as any;
		const hydrateSession = vi.fn(async () => {});
		const refreshDiskSessions = vi.fn(async () => {});
		const fakeStore = {
			...store,
			sessions: { forkmsgcancel: createSessionViewState("forkmsgcancel") },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession,
			refreshDiskSessions,
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="forkmsgcancel" />);
		(el.querySelector(".session-bar .session-controls .switcher:last-child") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		[...el.querySelectorAll("button")].find((button) => button.textContent?.includes("fork"))?.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		// Ignore the mount-time hydration; assert only what the fork handler does.
		hydrateSession.mockClear();
		refreshDiskSessions.mockClear();
		(el.querySelector(".fork-message") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.fork).toHaveBeenCalledWith("forkmsgcancel", "u1");
		// The shared finishFork helper must inform the user for the message-fork flow too:
		// the modal stays open with a message, the composer is not pre-filled, and no
		// session churn happens as if a branch had been created.
		expect(el.querySelector(".fork-message")).not.toBeNull();
		expect(el.querySelector(".pair-error")?.textContent ?? "").toMatch(/no new branch|cancelled/i);
		expect((el.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");
		expect(hydrateSession).not.toHaveBeenCalled();
		expect(refreshDiskSessions).not.toHaveBeenCalled();
	});

	it("session stats popover shows the detailed stats breakdown", async () => {
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: { stats: createSessionViewState("stats") },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="stats" />);
		(el.querySelector(".stats-trigger") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.stats).toHaveBeenCalledWith("stats");
		expect(el.textContent).toContain("user messages");
		expect(el.textContent).toContain("total tokens");
		expect(el.textContent).toContain("$0.4200");
	});

	it("rejects image batches over the aggregate cap without adding previews", async () => {
		const urls = stubObjectUrls();
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: { image: createSessionViewState("image") },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="image" />);
		const input = el.querySelector('input[accept="image/*"]') as HTMLInputElement;
		Object.defineProperty(input, "files", {
			configurable: true,
			value: [
				sizedImage("one.png", 9 * 1024 * 1024),
				sizedImage("two.png", 9 * 1024 * 1024),
				sizedImage("three.png", 9 * 1024 * 1024),
			],
		});

		input.dispatchEvent(new Event("change", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain(`total inline images exceed ${maxTotalImageBytesLabel()}`);
		expect(el.querySelector(".attachment-thumb")).toBeNull();
		expect(urls.createObjectURL).not.toHaveBeenCalled();
	});

	it("removing an image attachment revokes its preview URL", async () => {
		const urls = stubObjectUrls();
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: { image: createSessionViewState("image") },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="image" />);
		const input = el.querySelector('input[accept="image/*"]') as HTMLInputElement;
		Object.defineProperty(input, "files", {
			configurable: true,
			value: [new File(["img"], "tiny.png", { type: "image/png" })],
		});
		input.dispatchEvent(new Event("change", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.querySelector(".attachment-thumb img")?.getAttribute("src")).toBe("blob:mock-1");
		(el.querySelector('button[aria-label="remove image"]') as HTMLButtonElement).click();

		expect(urls.revokeObjectURL).toHaveBeenCalledWith("blob:mock-1");
		expect(el.querySelector(".attachment-thumb")).toBeNull();
	});

	it("image file attachments are sent with the prompt, then revoked and cleared", async () => {
		const urls = stubObjectUrls();
		vi.mocked(api.prompt).mockClear();
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: { image: createSessionViewState("image") },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="image" />);
		const input = el.querySelector('input[accept="image/*"]') as HTMLInputElement;
		const file = new File(["img"], "tiny.png", { type: "image/png" });
		Object.defineProperty(input, "files", { configurable: true, value: [file] });
		input.dispatchEvent(new Event("change", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(el.querySelector(".attachment-thumb img")?.getAttribute("src")).toBe("blob:mock-1");
		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
		textarea.value = "describe this";
		textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
		textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(api.prompt).toHaveBeenCalledWith(
			"image",
			expect.stringContaining("Attached images included inline with this turn"),
			undefined,
			[{ mimeType: "image/png", data: "aW1n" }],
		);
		expect(vi.mocked(api.prompt).mock.calls[0]?.[1]).toContain("tiny.png");
		expect(urls.revokeObjectURL).toHaveBeenCalledWith("blob:mock-1");
		expect(el.querySelector(".attachment-thumb")).toBeNull();
	});

	it("preserves attachments and composer text when a built-in command is rejected", async () => {
		stubObjectUrls();
		vi.mocked(api.commands).mockResolvedValue({
			commands: [{ name: "fork", description: "Fork", source: "builtin", dashboard: true }],
		});
		vi.mocked(api.prompt).mockClear();
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: { image: createSessionViewState("image") },
			fleet: () => ({ runtimes: [], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="image" />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const input = el.querySelector('input[accept="image/*"]') as HTMLInputElement;
		Object.defineProperty(input, "files", {
			configurable: true,
			value: [new File(["img"], "tiny.png", { type: "image/png" })],
		});
		input.dispatchEvent(new Event("change", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));
		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
		textarea.value = "/fork";
		textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
		textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(api.prompt).not.toHaveBeenCalled();
		expect(textarea.value).toBe("/fork");
		expect(el.querySelector(".attachment-thumb")).not.toBeNull();
		expect(el.textContent).toContain("nothing was sent or discarded");
	});

	it("generic file attachments upload to the workspace and send paths, not inline file contents", async () => {
		vi.mocked(api.prompt).mockClear();
		vi.mocked(api.upload).mockClear();
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: { files: createSessionViewState("files") },
			fleet: () => ({
				runtimes: [
					{
						key: "files",
						cwd: "/home/test/project",
						state: {
							sessionId: "files",
							thinkingLevel: "off",
							isStreaming: false,
							isCompacting: false,
							steeringMode: "all",
							followUpMode: "all",
							autoCompactionEnabled: true,
							messageCount: 0,
							pendingMessageCount: 0,
						},
						backgroundAgents: [],
						needsAttention: false,
						createdAt: new Date().toISOString(),
						lastActivity: new Date().toISOString(),
					},
				],
				diskSessions: [],
			}),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="files" />);
		const input = el.querySelector('input[type="file"]:not([accept])') as HTMLInputElement;
		const file = new File(["binary-content-should-not-be-in-prompt"], "archive.zip", {
			type: "application/zip",
		});
		Object.defineProperty(input, "files", { configurable: true, value: [file] });
		input.dispatchEvent(new Event("change", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 20));
		(el.querySelector(".send") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.upload).toHaveBeenCalledWith(
			"/home/test/project/.dreb-dashboard-uploads",
			expect.objectContaining({ name: expect.stringContaining("archive.zip") }),
			false,
		);
		expect(api.prompt).toHaveBeenCalledWith("files", expect.stringContaining("Attached files uploaded to the host"));
		const promptText = vi.mocked(api.prompt).mock.calls[0]?.[1] as string;
		expect(promptText).toContain("archive.zip");
		expect(promptText).toContain("/home/test/project/.dreb-dashboard-uploads/");
		expect(promptText).not.toContain("binary-content-should-not-be-in-prompt");
	});

	it("fleet cards show task progress from runtime state when session is not hydrated", () => {
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: {},
			fleet: () => ({
				runtimes: [
					{
						key: "k1",
						cwd: "/repo",
						state: {
							sessionId: "s1",
							tasks: [
								{ id: "1", title: "Done task", status: "completed" },
								{ id: "2", title: "WIP task", status: "in_progress" },
							],
							thinkingLevel: "off",
							isStreaming: false,
							isCompacting: false,
							steeringMode: "all",
							followUpMode: "all",
							autoCompactionEnabled: true,
							messageCount: 1,
							pendingMessageCount: 0,
						},
						backgroundAgents: [],
						needsAttention: false,
						createdAt: new Date().toISOString(),
						lastActivity: new Date().toISOString(),
					},
				],
				diskSessions: [],
			}),
			hydrateSession: async () => {},
		};
		const el = mount(() => <FleetScreen store={fakeStore} />);
		expect(el.querySelector(".session-meta")?.textContent).toContain("tasks 1/2");
	});

	it("fleet cards keep runtime task progress after a live event creates an unhydrated session entry", () => {
		const runtimeTasks = [
			{ id: "1", title: "Done task", status: "completed" as const },
			{ id: "2", title: "WIP task", status: "in_progress" as const },
		];
		const runtime = (key: string) => ({
			key,
			cwd: `/repo/${key}`,
			state: {
				sessionId: `${key}-session`,
				tasks: runtimeTasks,
				thinkingLevel: "off",
				isStreaming: true,
				isCompacting: false,
				steeringMode: "all",
				followUpMode: "all",
				autoCompactionEnabled: true,
				messageCount: 3,
				pendingMessageCount: 0,
			},
			backgroundAgents: [],
			needsAttention: false,
			createdAt: new Date(0).toISOString(),
			lastActivity: new Date(0).toISOString(),
		});
		// An SSE event for a session this browser never opened creates its reducer entry
		// without any task knowledge.
		const streamed = createSessionViewState("streamed");
		applySessionEvent(streamed, { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: {} });
		expect(streamed.tasks).toBeUndefined();
		// A tasks_update is authoritative for the client, including an explicit empty list.
		const cleared = createSessionViewState("cleared");
		applySessionEvent(cleared, { type: "tasks_update", tasks: [] });
		expect(cleared.tasks).toEqual([]);
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: { streamed, cleared },
			fleet: () => ({ runtimes: [runtime("streamed"), runtime("cleared")], diskSessions: [] }),
			hydrateSession: async () => {},
		};
		const el = mount(() => <FleetScreen store={fakeStore} />);
		const meta = (key: string) =>
			[...el.querySelectorAll(".session-card")]
				.find((card) => card.querySelector(".session-project")?.textContent === `/repo/${key}`)
				?.querySelector(".session-meta")?.textContent;
		expect(meta("streamed")).toContain("tasks 1/2");
		expect(meta("cleared")).not.toContain("tasks");
	});

	it("fleet cards use lastAssistantText as a muted activity preview", () => {
		const store = makeStore() as any;
		const fakeStore = {
			...store,
			sessions: {},
			fleet: () => ({
				runtimes: [
					{
						key: "preview",
						cwd: "/repo",
						state: {
							sessionId: "preview-session",
							thinkingLevel: "off",
							isStreaming: false,
							isCompacting: false,
							steeringMode: "all",
							followUpMode: "all",
							autoCompactionEnabled: true,
							messageCount: 1,
							pendingMessageCount: 0,
						},
						stats: { tokensTotal: 1, cost: 0.01 },
						backgroundAgents: [],
						needsAttention: false,
						lastAssistantText: "last assistant preview text",
						createdAt: new Date().toISOString(),
						lastActivity: new Date().toISOString(),
					},
				],
				diskSessions: [],
			}),
		};
		const el = mount(() => <FleetScreen store={fakeStore} />);
		expect(el.querySelector(".activity")?.textContent).toContain("last assistant preview text");
	});

	it("fleet cards prefer the latest client assistant text over the runtime fallback", () => {
		const store = makeStore() as any;
		const session = createSessionViewState("preview");
		session.entries = [
			{ kind: "assistant", streaming: false, blocks: [{ kind: "text", text: "older assistant reply" }] },
			{
				kind: "assistant",
				streaming: false,
				blocks: [
					{ kind: "thinking", text: "hidden" },
					{ kind: "text", text: "latest client reply" },
				],
			},
		];
		const fakeStore = {
			...store,
			sessions: { preview: session },
			fleet: () => ({
				runtimes: [
					{
						key: "preview",
						cwd: "/repo",
						state: {
							sessionId: "preview",
							thinkingLevel: "off",
							isStreaming: false,
							isCompacting: false,
							steeringMode: "all",
							followUpMode: "all",
							autoCompactionEnabled: true,
							messageCount: 1,
							pendingMessageCount: 0,
						},
						backgroundAgents: [],
						needsAttention: false,
						lastAssistantText: "stale runtime fallback",
						createdAt: new Date().toISOString(),
						lastActivity: new Date().toISOString(),
					},
				],
				diskSessions: [],
			}),
		};
		const el = mount(() => <FleetScreen store={fakeStore} />);
		expect(el.querySelector(".activity")?.textContent).toContain("latest client reply");
		expect(el.querySelector(".activity")?.textContent).not.toContain("stale runtime fallback");
	});

	it("model selector defaults to scoped models and patches its card without a fleet fetch", async () => {
		vi.mocked(api.models).mockResolvedValue({
			models: [{ provider: "anthropic", id: "all-only", name: "All Only", contextWindow: 1000, reasoning: false }],
		});
		const store = makeStore() as any;
		const setRuntimeModel = vi.fn();
		const fakeStore = {
			...store,
			setRuntimeModel,
			sessions: { k1: createSessionViewState("k1") },
			fleet: () => ({
				runtimes: [
					{
						key: "k1",
						cwd: "/repo",
						state: {
							sessionId: "s1",
							thinkingLevel: "off",
							isStreaming: false,
							isCompacting: false,
							steeringMode: "all",
							followUpMode: "all",
							autoCompactionEnabled: true,
							messageCount: 0,
							pendingMessageCount: 0,
							model: { provider: "github-copilot", id: "scoped-model" },
							scopedModels: [{ provider: "github-copilot", id: "scoped-model", name: "Scoped Model" }],
						},
						backgroundAgents: [],
						needsAttention: false,
						createdAt: new Date().toISOString(),
						lastActivity: new Date().toISOString(),
					},
				],
				diskSessions: [],
			}),
			hydrateSession: async () => {},
		};
		const el = mount(() => <SessionScreen store={fakeStore} sessionKey="k1" />);

		(el.querySelector(".model-switcher") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("scoped");
		expect(el.textContent).toContain("scoped-model");
		expect(el.textContent).not.toContain("all-only");
		vi.mocked(api.fleet).mockClear();
		(el.querySelector(".model-row") as HTMLButtonElement).click();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(setRuntimeModel).toHaveBeenCalledWith("k1", {
			model: { provider: "test", id: "m1" },
			thinkingLevel: "off",
			availableThinkingLevels: ["off"],
			settingsRevision: 1,
		});
		expect(vi.mocked(api.fleet)).not.toHaveBeenCalled();
	});

	it("expanded thinking is the default for fresh browsers (opt-out, not opt-in)", async () => {
		// afterEach forces the signal to false — reload from clean storage to
		// exercise the real default path.
		window.localStorage.clear();
		const { reloadExpandThinkingPreference, expandThinking } = await import("../../src/client/state/preferences.js");
		reloadExpandThinkingPreference();
		expect(expandThinking()).toBe(true);

		// An explicit opt-out is honored.
		window.localStorage.setItem("dreb.dashboard.expandThinking", "false");
		reloadExpandThinkingPreference();
		expect(expandThinking()).toBe(false);
	});

	it("subagent drill-in hydrates from the on-disk session log on mount", async () => {
		vi.mocked(api.subagentMessages).mockResolvedValue({
			agent: {
				agentId: "bg9",
				agentType: "Explore",
				taskSummary: "hydrated task",
				startedAt: new Date().toISOString(),
				status: "completed",
			},
			messages: [{ role: "assistant", content: [{ type: "text", text: "found the answer on disk" }] }],
		});
		// Real store: hydrateSubagent must create the session + subagent state
		// from nothing (browser reloaded — reducer state is empty).
		const store = makeStore();
		const el = mount(() => <SubagentScreen store={store} sessionKey="k-reload" agentId="bg9" />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(api.subagentMessages).toHaveBeenCalledWith("k-reload", "bg9", expect.any(AbortSignal));
		expect(el.textContent).toContain("found the answer on disk");
		expect(el.textContent).toContain("hydrated task");
	});

	it("subagent drill-in surfaces hydration errors loudly", async () => {
		vi.mocked(api.subagentMessages).mockRejectedValue(new Error("No session log found for this agent"));
		const store = makeStore();
		const el = mount(() => <SubagentScreen store={store} sessionKey="k-reload" agentId="bg-missing" />);
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(el.textContent).toContain("No session log found for this agent");
	});

	it("subagent transcript independently observes content and viewport geometry", async () => {
		const observers: Array<{ callback: ResizeObserverCallback; observed?: Element }> = [];
		class FakeRO {
			private readonly registration: { callback: ResizeObserverCallback; observed?: Element };
			constructor(callback: ResizeObserverCallback) {
				this.registration = { callback };
				observers.push(this.registration);
			}
			observe(element: Element): void {
				this.registration.observed = element;
			}
			unobserve(): void {}
			disconnect(): void {}
		}
		const priorRO = (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
		(globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver =
			FakeRO as unknown as typeof ResizeObserver;
		try {
			vi.mocked(api.subagentMessages).mockResolvedValue({
				agent: {
					agentId: "bg-ro",
					agentType: "Explore",
					taskSummary: "streaming task",
					startedAt: new Date().toISOString(),
					status: "running",
				},
				messages: [{ role: "assistant", content: [{ type: "text", text: "streaming output" }] }],
			});
			const store = makeStore();
			const el = mount(() => <SubagentScreen store={store} sessionKey="k-ro-sub" agentId="bg-ro" />);
			await new Promise((resolve) => setTimeout(resolve, 10));
			const chat = el.querySelector(".chat") as HTMLElement;
			const chatInner = el.querySelector(".chat-inner") as HTMLElement;
			let scrollHeight = 500;
			let clientHeight = 100;
			let scrollTop = 0;
			let scrollWrites = 0;
			Object.defineProperty(chat, "clientHeight", { configurable: true, get: () => clientHeight });
			Object.defineProperty(chat, "scrollHeight", { configurable: true, get: () => scrollHeight });
			Object.defineProperty(chat, "scrollTop", {
				configurable: true,
				get: () => scrollTop,
				set: (value: number) => {
					scrollTop = value;
					scrollWrites++;
				},
			});
			expect(observers.map((observer) => observer.observed)).toEqual([chatInner, chat]);

			// Parked at the bottom; async growth with no revision must re-pin. Flush
			// any pending mount pin first so only the observer-driven re-pin can
			// satisfy the assertion.
			await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
			chat.scrollTop = 400;
			chat.dispatchEvent(new Event("scroll", { bubbles: true }));
			scrollWrites = 0;

			const contentObserver = observers.find((observer) => observer.observed === chatInner);
			expect(contentObserver).toBeDefined();
			scrollHeight = 1000;
			contentObserver?.callback([], {} as ResizeObserver);
			await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
			expect(chat.scrollTop).toBe(1000);

			const viewportObserver = observers.find((observer) => observer.observed === chat);
			expect(viewportObserver).toBeDefined();
			scrollWrites = 0;
			clientHeight = 200;
			viewportObserver?.callback([], {} as ResizeObserver);
			await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
			expect(scrollWrites).toBe(1);

			// A deliberate up-scroll (wheel-up) suspends follow; later observed growth
			// must not yank the view back down.
			chat.dispatchEvent(new WheelEvent("wheel", { deltaY: -20, bubbles: true }));
			chat.scrollTop = 200;
			chat.dispatchEvent(new Event("scroll", { bubbles: true }));
			scrollHeight = 1600;
			contentObserver?.callback([], {} as ResizeObserver);
			await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
			expect(chat.scrollTop).toBe(200);
		} finally {
			(globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver = priorRO;
		}
	});

	it("hydrateSession re-seeds background agents from its atomic runtime snapshot", async () => {
		vi.mocked(api.hydrate).mockResolvedValue({
			key: "k-reload",
			state: {
				sessionId: "k-reload",
				tasks: [],
				thinkingLevel: "off",
				isStreaming: false,
				isCompacting: false,
				steeringMode: "all",
				followUpMode: "all",
				autoCompactionEnabled: true,
				messageCount: 0,
				pendingMessageCount: 0,
			},
			messages: [],
			backgroundAgents: [
				{
					agentId: "bg7",
					agentType: "feature-dev",
					taskSummary: "registry-seeded task",
					startedAt: new Date().toISOString(),
					status: "running",
					arbitrations: [
						{
							status: "success",
							proposed: { agent: "Explore", model: "provider/frontier", thinking: "high" },
							final: { agent: "feature-dev", model: "provider/cheap", thinking: "low" },
							changed: ["agent", "model", "thinking"],
						},
					],
				},
			],
			barrierSeq: 0,
		});
		const store = makeStore();
		await store.hydrateSession("k-reload");

		expect(store.sessions["k-reload"]?.backgroundAgents.bg7).toMatchObject({
			agentType: "feature-dev",
			taskSummary: "registry-seeded task",
			arbitrations: [{ final: { agent: "feature-dev", model: "provider/cheap", thinking: "low" } }],
		});
		const el = mount(() => <SessionScreen store={store} sessionKey="k-reload" />);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(el.textContent).toContain("feature-dev — registry-seeded task");
		expect(el.textContent).toContain("provider/cheap @ low");
	});

	it("tool cards render full inputs expanded (subagent task markdown, generic long args)", () => {
		const longTask = `investigate the following:\n\n- ${"x".repeat(150)}\n- item two`;
		const el = mount(() => (
			<Transcript
				entries={[
					{
						kind: "tool",
						toolCallId: "t1",
						toolName: "subagent",
						args: { task: longTask },
						status: "done",
						resultText: "## Agent: Explore\n\ndone",
						startedAt: Date.now(),
					},
					{
						kind: "tool",
						toolCallId: "t2",
						toolName: "web_search",
						args: { query: `a long query ${"y".repeat(120)}` },
						status: "done",
						resultText: "results",
						startedAt: Date.now(),
					},
				]}
			/>
		));

		for (const details of el.querySelectorAll("details.tool") as NodeListOf<HTMLDetailsElement>) {
			setDetailsOpen(details, true);
		}
		const inputs = el.querySelectorAll(".tool-input");
		expect(inputs.length).toBe(2);
		// Subagent task renders as markdown (list), in full.
		expect(inputs[0]?.querySelector(".markdown-body li")?.textContent).toContain("x".repeat(150));
		// Generic long string arg gets a labeled full-text section.
		expect(inputs[1]?.textContent).toContain("query");
		expect(inputs[1]?.textContent).toContain("y".repeat(120));
	});

	it("markdown-contract tool results render as markdown; suggest_next uses details", () => {
		const el = mount(() => (
			<Transcript
				entries={[
					{
						kind: "tool",
						toolCallId: "t1",
						toolName: "subagent",
						args: { task: "short" },
						status: "done",
						resultText: "## Agent: Explore\n\n**bold finding**",
						startedAt: Date.now(),
					},
					{
						kind: "tool",
						toolCallId: "t2",
						toolName: "suggest_next",
						args: {
							command: "/skill:mach6-push",
							summary: `Fixed *all* the bugs. ${"Detail sentence repeated for length. ".repeat(3)}`,
						},
						status: "done",
						resultText: "Suggestion registered: /skill:mach6-push",
						details: {
							suggestion: "/skill:mach6-push",
							summary: `Fixed *all* the bugs. ${"Detail sentence repeated for length. ".repeat(3)}`,
						},
						startedAt: Date.now(),
					},
				]}
			/>
		));

		setDetailsOpen(el.querySelector("details.tool") as HTMLDetailsElement, true);
		const results = el.querySelectorAll(".tool-result");
		// Subagent completion report: markdown headers/bold, not <pre>.
		expect(results[0]?.querySelector(".markdown-body h2")?.textContent).toBe("Agent: Explore");
		expect(results[0]?.querySelector("pre")).toBeNull();
		// suggest_next renders the markdown summary + the command, not the raw ack.
		expect(results[1]?.querySelector(".markdown-body em")?.textContent).toBe("all");
		expect(results[1]?.textContent).toContain("/skill:mach6-push");
		expect(results[1]?.textContent).not.toContain("Suggestion registered");
		// The summary renders exactly once — no duplicate via the generic
		// long-string input-section fallback.
		const card = el.querySelectorAll("details.tool")[1]!;
		expect(card.querySelectorAll(".tool-input").length).toBe(0);
	});

	it("edit tool cards render details.diff instead of the acknowledgement", () => {
		const edit = toolEntryFromEvents({
			toolName: "edit",
			args: { path: "/tmp/file.ts" },
			resultText: "Successfully replaced text in /tmp/file.ts.",
			details: { diff: "+123 added line\n-45 removed line\n 12 context" },
		});
		const el = mount(() => <Transcript entries={[edit]} />);

		expect(el.querySelector(".diff-add")?.textContent).toBe("+123 added line");
		expect(el.querySelector(".diff-del")?.textContent).toBe("-45 removed line");
		expect(el.textContent).toContain(" 12 context");
		expect(el.textContent).not.toContain("Successfully replaced text");
	});

	it("edit tool cards fall back to resultText when no diff details are present", () => {
		const edit = toolEntryFromEvents({
			toolName: "edit",
			args: { path: "/tmp/file.ts" },
			resultText: "Successfully replaced text in /tmp/file.ts.",
		});
		const el = mount(() => <Transcript entries={[edit]} />);

		expect(el.querySelector(".diff-add")).toBeNull();
		expect(el.querySelector(".diff-del")).toBeNull();
		expect(el.querySelector(".tool-result pre")?.textContent).toBe("Successfully replaced text in /tmp/file.ts.");
	});

	it("read tool results are syntax-highlighted by file extension", () => {
		const read = toolEntryFromEvents({
			toolName: "read",
			args: { path: "/tmp/example.ts" },
			resultText: "export const answer = 42;\nfunction call() { return answer; }",
		});
		const el = mount(() => <Transcript entries={[read]} />);
		const code = el.querySelector(".tool-result code.hljs");

		expect(code).not.toBeNull();
		expect(code?.innerHTML).toContain("<span");
		expect(code?.textContent).toContain("export const answer = 42");
	});

	it("completed legible tool cards including bash are open by default", () => {
		const entries = [
			toolEntryFromEvents({ toolName: "read", args: { path: "/tmp/a.ts" }, resultText: "const a = 1;" }),
			toolEntryFromEvents({
				toolName: "edit",
				args: { path: "/tmp/a.ts" },
				resultText: "Successfully replaced text in /tmp/a.ts.",
				details: { diff: "+1 const a = 2;" },
			}),
			toolEntryFromEvents({
				toolName: "write",
				args: { path: "/tmp/b.ts", content: "export const b = 2;" },
				resultText: "Wrote /tmp/b.ts.",
			}),
			toolEntryFromEvents({
				toolName: "suggest_next",
				args: { command: "/skill:mach6-push" },
				resultText: "Suggestion registered: /skill:mach6-push",
				details: { suggestion: "/skill:mach6-push", summary: "Fixed **everything**" },
			}),
			toolEntryFromEvents({ toolName: "bash", args: { command: "echo done" }, resultText: "done" }),
		];
		const el = mount(() => <Transcript entries={entries} />);
		const tools = Array.from(el.querySelectorAll("details.tool")) as HTMLDetailsElement[];

		// read/edit/write/suggest_next AND bash are all legible-open by default.
		expect(tools.slice(0, 5).every((tool) => tool.open && tool.hasAttribute("open"))).toBe(true);
	});

	it("suggest_next completed card shows markdown summary and command without interaction", () => {
		const suggestNext = toolEntryFromEvents({
			toolName: "suggest_next",
			args: { command: "/skill:mach6-push" },
			resultText: "Suggestion registered: /skill:mach6-push",
			details: { suggestion: "/skill:mach6-push", summary: "Fixed *all* maintainer bugs" },
		});
		const el = mount(() => <Transcript entries={[suggestNext]} />);
		const tool = el.querySelector("details.tool") as HTMLDetailsElement | null;

		expect(tool?.open).toBe(true);
		expect(tool?.querySelector(".markdown-body em")?.textContent).toBe("all");
		expect(tool?.querySelector(".suggested-command code")?.textContent).toBe("/skill:mach6-push");
		expect(tool?.textContent).not.toContain("Suggestion registered");
	});

	const IMAGE_ID = "a".repeat(64);
	const SECOND_IMAGE_ID = "b".repeat(64);
	const imageEntry = (images: ToolEntry["images"], toolName = "read"): ToolEntry => ({
		kind: "tool",
		toolCallId: `image-${toolName}`,
		toolName,
		args: {},
		status: "done",
		resultText: "",
		images,
		startedAt: Date.now(),
	});

	it("requests a bounded preview by default using a same-origin reference URL", () => {
		const read = imageEntry([{ id: IMAGE_ID, mimeType: "image/png", size: 1234 }]);
		const el = mount(() => <Transcript entries={[read]} imageScope={{ runtimeKey: "runtime one" }} />);
		const img = el.querySelector("img.tool-image") as HTMLImageElement | null;

		expect(img?.getAttribute("src")).toBe(`/api/runtimes/runtime%20one/images/${IMAGE_ID}/preview`);
		expect(el.textContent).toContain("load original · 2 KB");
	});

	it("renders photo-button uploads as previews in user transcript entries", () => {
		const user: UserEntry = {
			kind: "user",
			text: "describe this",
			images: [{ id: IMAGE_ID, mimeType: "image/png", size: 1234 }],
		};
		const el = mount(() => <Transcript entries={[user]} imageScope={{ runtimeKey: "runtime" }} />);
		const image = el.querySelector(".entry.user img.tool-image") as HTMLImageElement | null;

		expect(image?.alt).toBe("Uploaded image");
		expect(image?.getAttribute("src")).toBe(`/api/runtimes/runtime/images/${IMAGE_ID}/preview`);
	});

	it("renders image references for extension tools and encoded subagent scopes", () => {
		const custom = imageEntry([{ id: IMAGE_ID, mimeType: "image/webp", size: 10 }], "extension_image");
		const el = mount(() => (
			<Transcript entries={[custom]} imageScope={{ runtimeKey: "runtime", agentId: "agent/one" }} />
		));
		const tool = el.querySelector("details.tool") as HTMLDetailsElement;
		setDetailsOpen(tool, true);
		expect(el.querySelector("img.tool-image")?.getAttribute("src")).toBe(
			`/api/runtimes/runtime/subagents/agent%2Fone/images/${IMAGE_ID}/preview`,
		);
	});

	it("placeholder mode assigns no src until preview loading is explicit", () => {
		setImageDisplayMode("placeholders");
		const read = imageEntry([{ id: IMAGE_ID, mimeType: "image/png", size: 1234 }]);
		const el = mount(() => <Transcript entries={[read]} imageScope={{ runtimeKey: "runtime" }} />);
		expect(el.querySelector("img.tool-image")).toBeNull();
		const button = Array.from(el.querySelectorAll("button")).find(
			(candidate) => candidate.textContent === "load preview",
		)!;
		button.click();
		expect(el.querySelector("img.tool-image")?.getAttribute("src")).toBe(
			`/api/runtimes/runtime/images/${IMAGE_ID}/preview`,
		);
	});

	it("preview click opens a lightbox with the same preview URL", () => {
		const read = imageEntry([{ id: IMAGE_ID, mimeType: "image/png", size: 1234 }]);
		const el = mount(() => <Transcript entries={[read]} imageScope={{ runtimeKey: "runtime" }} />);
		(el.querySelector(".tool-image-button") as HTMLButtonElement).click();
		const dialog = el.querySelector('[role="dialog"]');
		expect(dialog?.querySelector("img")?.getAttribute("src")).toBe(
			`/api/runtimes/runtime/images/${IMAGE_ID}/preview`,
		);
	});

	it("closes the image lightbox with Escape", () => {
		const read = imageEntry([{ id: IMAGE_ID, mimeType: "image/png", size: 1234 }]);
		const el = mount(() => <Transcript entries={[read]} imageScope={{ runtimeKey: "runtime" }} />);
		(el.querySelector(".tool-image-button") as HTMLButtonElement).click();
		expect(el.querySelector('[role="dialog"]')).not.toBeNull();

		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

		expect(el.querySelector('[role="dialog"]')).toBeNull();
	});

	it("large explicit originals confirm before assigning their URL", () => {
		const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
		const read = imageEntry([{ id: IMAGE_ID, mimeType: "image/png", size: 2 * 1024 * 1024 }]);
		const el = mount(() => <Transcript entries={[read]} imageScope={{ runtimeKey: "runtime" }} />);
		const action = Array.from(el.querySelectorAll("button")).find((candidate) =>
			candidate.textContent?.includes("load original"),
		)!;
		action.click();
		expect(confirm).toHaveBeenCalledOnce();
		expect(el.querySelector("img.tool-image")?.getAttribute("src")).toContain("/preview");
		confirm.mockReturnValue(true);
		action.click();
		expect(el.querySelector("img.tool-image")?.getAttribute("src")).toBe(
			`/api/runtimes/runtime/images/${IMAGE_ID}/original`,
		);
		confirm.mockRestore();
	});

	it("automatic-original mode assigns only the original without per-image confirmation", () => {
		const confirm = vi.spyOn(window, "confirm");
		setImageDisplayMode("originals");
		const read = imageEntry([{ id: IMAGE_ID, mimeType: "image/gif", size: 2 * 1024 * 1024 }]);
		const el = mount(() => <Transcript entries={[read]} imageScope={{ runtimeKey: "runtime" }} />);
		expect(el.querySelector("img.tool-image")?.getAttribute("src")).toBe(
			`/api/runtimes/runtime/images/${IMAGE_ID}/original`,
		);
		expect(confirm).not.toHaveBeenCalled();
		confirm.mockRestore();
	});

	it("keeps preview fallback and original retry actions after an original load fails", () => {
		const read = imageEntry([{ id: IMAGE_ID, mimeType: "image/png", size: 1234 }]);
		const el = mount(() => <Transcript entries={[read]} imageScope={{ runtimeKey: "runtime" }} />);
		const original = Array.from(el.querySelectorAll("button")).find((candidate) =>
			candidate.textContent?.includes("load original"),
		)!;
		original.click();
		el.querySelector("img.tool-image")?.dispatchEvent(new Event("error"));

		expect(el.querySelector('[role="alert"]')?.textContent).toContain("Could not load original");
		expect(el.querySelector("img.tool-image")).toBeNull();
		expect(el.textContent).toContain("retry preview");
		expect(el.textContent).toContain("load original");

		const retryPreview = Array.from(el.querySelectorAll("button")).find(
			(candidate) => candidate.textContent === "retry preview",
		)!;
		retryPreview.click();
		expect(el.querySelector("img.tool-image")?.getAttribute("src")).toBe(
			`/api/runtimes/runtime/images/${IMAGE_ID}/preview`,
		);
		expect(el.querySelector('[role="alert"]')).toBeNull();
	});

	it("rejects disallowed MIME types and malformed IDs as defense-in-depth", () => {
		const read = imageEntry([
			{ id: IMAGE_ID, mimeType: "image/svg+xml" as "image/png", size: 10 },
			{ id: "bad", mimeType: "image/png", size: 10 },
		]);
		const el = mount(() => <Transcript entries={[read]} imageScope={{ runtimeKey: "runtime" }} />);
		expect(el.querySelector(".tool-images")).toBeNull();
	});

	it("renders multiple valid image references", () => {
		const read = imageEntry([
			{ id: IMAGE_ID, mimeType: "image/png", size: 10 },
			{ id: SECOND_IMAGE_ID, mimeType: "image/webp", size: 20 },
		]);
		const el = mount(() => <Transcript entries={[read]} imageScope={{ runtimeKey: "runtime" }} />);
		expect(el.querySelectorAll("img.tool-image")).toHaveLength(2);
	});
});
