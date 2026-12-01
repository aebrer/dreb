import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RpcEvent } from "@dreb/coding-agent/rpc";
import type { AutomationRun } from "../../src/shared/automation.js";
import type { RuntimeInfoDto, SessionInfoDto } from "../../src/shared/protocol.js";
import { FIXTURE_PROJECTS, type LiveRuntimeScenario, NOW_MS } from "./scenario.js";
import { type AssistantMessage, SessionBuilder, toJsonl } from "./session-builder.js";

const model = { provider: "fixture", model: "offline", tools: [] };

const withSetupFile = (fixtureFile: string, run: Omit<AutomationRun, "setupFile">): AutomationRun => ({
	...run,
	setupFile: join(dirname(fixtureFile), `${run.id}-setup.jsonl`),
});

function materializeRunSetup(run: AutomationRun): SessionInfoDto {
	const { cwd, name, instructions: firstMessage } = run.draft;
	const id = `${run.id}-setup`;
	const startedAt = run.startedAt - 60_000;
	const session = new SessionBuilder({
		id,
		cwd,
		name,
		startedAt,
		model: { provider: model.provider, id: model.model, api: "openai-completions" },
	})
		.user(firstMessage)
		.build();
	writeFileSync(run.setupFile, toJsonl(session));
	return {
		path: run.setupFile,
		id,
		cwd,
		name,
		firstMessage,
		created: new Date(startedAt).toISOString(),
		modified: new Date(session.endedAt).toISOString(),
		messageCount: session.messages.length,
	};
}

/** Persist finished runs only; the server intentionally interrupts active history on startup. */
export function automationHistory(fixtureFile: string): Array<AutomationRun & { owner: "local" }> {
	const finished: Array<Omit<AutomationRun, "setupFile">> = [
		{
			id: "station-cache-review",
			draft: {
				name: "Station cache review",
				cwd: FIXTURE_PROJECTS.tidewatch,
				instructions: "Verify the station cache offline",
				orchestrator: model,
				guard: model,
			},
			status: "stopped",
			startedAt: NOW_MS - 720_000,
			endedAt: NOW_MS - 120_000,
			compactions: 1,
			decisions: [{ at: NOW_MS - 120_000, action: "stop", report: "All offline cache checks passed." }],
			guardFiles: [],
			report: "Station data is available without a network connection.",
		},
		{
			id: "tide-table-audit",
			draft: {
				name: "Tide table audit",
				cwd: FIXTURE_PROJECTS.tidewatch,
				instructions: "Check the cached tide tables",
				orchestrator: model,
				guard: model,
			},
			status: "stopped",
			startedAt: NOW_MS - 1_800_000,
			endedAt: NOW_MS - 1_600_000,
			compactions: 0,
			decisions: [],
			guardFiles: [],
			report: "Cached tide tables match the local records.",
		},
		{
			id: "kiln-log-inventory",
			draft: {
				name: "Firing log inventory",
				cwd: FIXTURE_PROJECTS.kiln,
				instructions: "List the saved firing logs",
				orchestrator: model,
				guard: model,
			},
			status: "interrupted",
			startedAt: NOW_MS - 600_000,
			endedAt: NOW_MS - 300_000,
			compactions: 0,
			decisions: [],
			guardFiles: [],
			report: "Interrupted by dashboard restart. Remaining work is unknown.",
		},
	];
	return finished.map((run) => ({ ...withSetupFile(fixtureFile, run), owner: "local" }));
}

const LIVE_SETUP: SessionInfoDto = {
	path: "/screenshot-fixture/automations/firing-log-setup.jsonl",
	id: "firing-log-setup",
	cwd: FIXTURE_PROJECTS.kiln,
	name: "Plan a firing log export",
	created: new Date(NOW_MS - 300_000).toISOString(),
	modified: new Date(NOW_MS - 55_000).toISOString(),
	firstMessage: "Help me plan a weekly firing log export.",
	messageCount: 2,
};

const CLOSED_SETUP: SessionInfoDto = {
	path: "/screenshot-fixture/automations/tide-alert-setup.jsonl",
	id: "tide-alert-setup",
	cwd: FIXTURE_PROJECTS.tidewatch,
	name: "Plan offline tide alerts",
	created: new Date(NOW_MS - 840_000).toISOString(),
	modified: new Date(NOW_MS - 90_000).toISOString(),
	firstMessage: "Plan tide alerts that work without a network connection.",
	messageCount: 4,
};

/** Display-only additions to the real inventory response, backed by the Fleet runtime projections. */
export function automationShowcase(
	fixtureFile: string,
	working: RuntimeInfoDto,
	reviewing: RuntimeInfoDto,
	idle: RuntimeInfoDto,
) {
	const activeRuns: Array<Omit<AutomationRun, "setupFile">> = [
		{
			id: "refresh-station-cache",
			draft: {
				name: "Refresh the offline station cache",
				cwd: working.cwd,
				instructions: "Refresh and verify the cached station data",
				orchestrator: model,
				guard: model,
			},
			status: "working",
			startedAt: Date.parse(working.createdAt),
			compactions: 0,
			decisions: [],
			workFile: working.state.sessionFile,
			guardFiles: [],
		},
		{
			id: "review-recipe-import",
			draft: {
				name: "Audit the recipe import",
				cwd: reviewing.cwd,
				instructions: "Check imported recipes for duplicates and missing ingredients",
				orchestrator: model,
				guard: model,
			},
			status: "reviewing",
			startedAt: Date.parse(reviewing.createdAt),
			compactions: 1,
			decisions: [],
			guardFiles: reviewing.state.sessionFile ? [reviewing.state.sessionFile] : [],
		},
	];
	const setup: RuntimeInfoDto = {
		key: LIVE_SETUP.id,
		cwd: LIVE_SETUP.cwd,
		createdAt: LIVE_SETUP.created,
		lastActivity: LIVE_SETUP.modified,
		needsAttention: false,
		backgroundAgents: [],
		lastAssistantText: "Which fields should the weekly export include?",
		state: {
			...idle.state,
			isStreaming: false,
			tasks: [],
			sessionFile: LIVE_SETUP.path,
			sessionId: LIVE_SETUP.id,
			sessionName: LIVE_SETUP.name,
			messageCount: LIVE_SETUP.messageCount ?? 0,
		},
	};
	const runs = activeRuns.map((run) => withSetupFile(fixtureFile, run));
	const runSetups = [...automationHistory(fixtureFile), ...runs].map(materializeRunSetup);
	return {
		runs,
		runSessions: {
			"refresh-station-cache": { ...working, lastAssistantText: "Verifying the cache against the station index." },
			// The pantry projection waits on an ask_user in Fleet. A Guard never waits for a person,
			// so the Automate card shows it reviewing instead.
			"review-recipe-import": {
				...reviewing,
				needsAttention: false,
				lastAssistantText: "Checking the imported recipes against the ingredient list.",
				state: { ...reviewing.state, isStreaming: true },
			},
		} satisfies Record<string, RuntimeInfoDto>,
		setups: [setup],
		// The live setup is also on disk, but must only appear once in the grid.
		diskSetups: [LIVE_SETUP, CLOSED_SETUP, ...runSetups],
	};
}

/** The browser test releases each SSE update only after observing the preceding frame. */
export class SetupTurns {
	private reply?: AssistantMessage;
	private text = "";
	private configured = false;

	constructor(
		private readonly runtime: LiveRuntimeScenario,
		private readonly emit: (event: RpcEvent) => void,
	) {}

	configure(config: { role: string }): void {
		if (this.configured || config.role !== "setup" || Object.keys(config).length !== 1)
			throw new Error("Expected one configureAutomation({ role: 'setup' })");
		this.configured = true;
	}

	get streaming(): boolean {
		return !!this.reply;
	}

	prompt(text: string): void {
		if (!this.configured || this.reply) throw new Error("Expected ordinary prompt on idle, configured setup session");
		const { model, session } = this.runtime;
		const user = { role: "user" as const, content: text, timestamp: NOW_MS + session.messages.length };
		this.text = "";
		this.reply = {
			role: "assistant",
			provider: model.provider,
			model: model.id,
			api: model.api,
			content: [],
			timestamp: user.timestamp + 1,
			stopReason: "stop",
			usage: {
				input: 0,
				output: 0,
				totalTokens: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		session.messages.push(user);
		this.emit({ type: "agent_start", model: { provider: model.provider, id: model.id } });
		this.emit({ type: "message_start", message: user });
		this.emit({ type: "message_end", message: user });
	}

	delta(delta: string): void {
		if (!this.reply) throw new Error("No pending fixture reply");
		if (!this.text) {
			this.emit({ type: "message_start", message: this.reply });
			this.emit({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
		}
		this.text += delta;
		this.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta } });
	}

	approvalQuestion(question: string): void {
		if (!this.streaming) throw new Error("Expected an active setup turn");
		this.emit({
			type: "extension_ui_request",
			method: "ask",
			id: "setup-draft",
			title: "Automation draft",
			questions: [
				{
					question,
					options: ["Approve"],
					freeTextLabel: "Or describe the changes you want",
					multiline: true,
					required: true,
				},
			],
		});
	}

	finish(reason: "stop" | "error" | "aborted", errorMessage?: string): void {
		if (!this.reply) throw new Error("No pending fixture reply");
		if (!this.text) this.emit({ type: "message_start", message: this.reply });
		else
			this.emit({
				type: "message_update",
				assistantMessageEvent: { type: "text_end", contentIndex: 0, content: this.text },
			});
		const message: AssistantMessage = {
			...this.reply,
			content: this.text ? [{ type: "text", text: this.text }] : [],
			stopReason: reason,
			errorMessage,
		};
		this.reply = undefined;
		this.runtime.session.messages.push(message);
		this.emit({ type: "message_end", message });
		this.emit({ type: "agent_end", messages: [message] });
	}
}
