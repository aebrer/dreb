import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { guardPrompt, orchestratorPrompt, setupPrompt } from "./automation-prompts.js";
import type { AskQuestion, AskRequest, ExtensionUIContext, ToolDefinition } from "./extensions/types.js";
import type { ModelRegistry } from "./model-registry.js";
import type { ToolDef } from "./tools/index.js";

const roleSpec = Type.Object(
	{ provider: Type.String(), model: Type.String(), tools: Type.Array(Type.String()) },
	{ additionalProperties: false },
);
type RoleSpec = Static<typeof roleSpec>;
const draftSchema = Type.Object(
	{
		name: Type.String({ minLength: 1, maxLength: 80 }),
		instructions: Type.String(),
		cwd: Type.String(),
		orchestrator: roleSpec,
		guard: roleSpec,
	},
	{ additionalProperties: false },
);
export type AutomationDraft = Static<typeof draftSchema>;
export type AutomationRoleOptions = { role: "setup" } | ({ role: "orchestrator" | "guard" } & RoleSpec);
export type AutomationDecision = { action: "stop" | "continue"; report: string };
/** A dialog that an unattended role opened. Nobody answers it; the turn ends and the Guard reviews it. */
export interface AutomationInputRequest {
	method: "ask" | "select" | "confirm" | "input" | "editor" | "custom";
	title?: string;
	/** Confirm message. */
	message?: string;
	/** Input placeholder. */
	placeholder?: string;
	/** Editor prefill. */
	prefill?: string;
	options?: string[];
	questions?: Pick<AskQuestion, "question" | "title" | "options">[];
}
export interface AutomationTurnResult {
	text?: string;
	error?: string;
	decision?: AutomationDecision;
	/** Dialogs opened during the turn, in order. Each one ended the turn without an answer. */
	inputRequests?: AutomationInputRequest[];
}

/**
 * Unattended roles never wait for a person. Every dialog resolves at once with no answer and is
 * reported through `request`, which ends the turn. Display-only calls still reach the host.
 */
export function unattendedUIContext(
	host: ExtensionUIContext,
	request: (input: AutomationInputRequest) => void,
): ExtensionUIContext {
	return Object.assign(Object.create(host) as ExtensionUIContext, {
		select: async (title: string, options: string[]) => {
			request({ method: "select", title, options });
			return undefined;
		},
		confirm: async (title: string, message: string) => {
			request({ method: "confirm", title, message });
			return false;
		},
		input: async (title: string, placeholder?: string) => {
			request({ method: "input", title, ...(placeholder !== undefined && { placeholder }) });
			return undefined;
		},
		editor: async (title: string, prefill?: string) => {
			request({ method: "editor", title, ...(prefill !== undefined && { prefill }) });
			return undefined;
		},
		ask: async ({ title, questions }: AskRequest) => {
			request({
				method: "ask",
				...(title !== undefined && { title }),
				questions: questions.map(({ question, title, options }) => ({ question, title, options })),
			});
			return undefined;
		},
		custom: async () => {
			request({ method: "custom" });
			return undefined as never;
		},
	});
}

export const automationSetupToolNames: readonly string[] = ["automation_options", "propose_automation"];
export const automationDecisionToolNames: readonly string[] = ["stop_automation", "continue_automation"];
const prompts = { setup: setupPrompt, orchestrator: orchestratorPrompt, guard: guardPrompt };
const stopParameters = Type.Object({ report: Type.String({ minLength: 1 }) });
const continueParameters = Type.Object({ feedback: Type.String({ minLength: 1 }) });

function validateTools(role: "orchestrator" | "guard", tools: string[]) {
	if (!Array.isArray(tools) || !tools.every((name) => typeof name === "string")) {
		throw new Error(`Invalid tool list for ${role}`);
	}
	if (new Set(tools).size !== tools.length) throw new Error(`Duplicate tools for ${role}`);
	for (const name of tools) {
		if (automationSetupToolNames.includes(name)) throw new Error(`Setup-only tool ${name} cannot be used by ${role}`);
		if (automationDecisionToolNames.includes(name))
			throw new Error(`Decision tool ${name} is built into Guard reviews, not a selectable grant`);
	}
}

export async function resolveAutomationModel(registry: ModelRegistry, spec: Pick<RoleSpec, "provider" | "model">) {
	const model = registry.find(spec.provider, spec.model);
	if (!model) throw new Error(`Unknown automation model: ${spec.provider}/${spec.model}`);
	if (!(await registry.getApiKey(model))) throw new Error(`No credentials for ${spec.provider}/${spec.model}`);
	return model;
}

function textResult(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined };
}

/** Session-owned authority; rebuilding tools must not reset either the grant or the approval gate. */
export class Automation {
	readonly role: AutomationRoleOptions["role"];
	readonly toolNames: readonly string[];
	readonly prompt: string;
	private generation = 0;
	private approved = false;

	constructor(
		options: AutomationRoleOptions,
		private registry: ModelRegistry,
		private sessionId: () => string,
		private onApproved: (draft: AutomationDraft) => void,
	) {
		this.role = options.role;
		this.prompt = prompts[options.role];
		if (options.role === "setup") {
			// Setup is an interactive surface like any other session: the session's full
			// tool set (builtins and extensions) plus the two setup-only tools below.
			this.toolNames = [];
		} else {
			validateTools(options.role, options.tools);
			this.toolNames = [...options.tools];
		}
	}

	/** Only the unattended roles are tool-bound to their approved grants; setup keeps session parity. */
	get restrictsTools(): boolean {
		return this.role !== "setup";
	}

	invalidateDraft() {
		this.generation++;
	}

	/** Setup-only tools, merged into the session's normal tool set. */
	createSetupExtras(getToolNames: () => string[]): Record<string, ToolDef> {
		const extras: Record<string, ToolDef> = {};
		extras.automation_options = {
			name: "automation_options",
			label: "Automation options",
			promptSnippet: "List available models and normal project tools",
			description:
				"List exact provider/model IDs, available project tools, and default tool candidates for both roles.",
			parameters: Type.Object({}),
			execute: async () => {
				const names = getToolNames();
				return textResult(
					JSON.stringify({
						models: this.registry.getAvailable().map(({ provider, id }) => ({ provider, model: id })),
						tools: { orchestrator: names, guard: names },
						// Defaults guide the draft, not the grant. Explicit choices still use the full registry.
						defaultTools: names.filter((name) => name !== "suggest_next" && name !== "ask_user"),
					}),
				);
			},
		};
		extras.propose_automation = this.proposalTool();
		return extras;
	}

	createGuardExtras(decide: (decision: AutomationDecision) => void): Record<string, ToolDef> {
		const stop: ToolDefinition<typeof stopParameters> = {
			name: "stop_automation",
			label: "Stop automation",
			description: "Stop the run and save this final report for the user.",
			parameters: stopParameters,
			execute: async (_id, { report }, signal) => {
				signal?.throwIfAborted();
				if (!report.trim()) throw new Error("A final report is required");
				decide({ action: "stop", report });
				return { ...textResult("Stop decision sent."), endTurn: true };
			},
		};
		const next: ToolDefinition<typeof continueParameters> = {
			name: "continue_automation",
			label: "Continue automation",
			description: "Authorize another worker turn and send it this feedback.",
			parameters: continueParameters,
			execute: async (_id, { feedback }, signal) => {
				signal?.throwIfAborted();
				if (!feedback.trim()) throw new Error("Feedback is required");
				decide({ action: "continue", report: feedback });
				return { ...textResult("Continue decision sent."), endTurn: true };
			},
		};
		return { [stop.name]: stop, [next.name]: next };
	}

	private proposalTool(): ToolDefinition<typeof draftSchema> {
		return {
			name: "propose_automation",
			label: "Propose automation",
			promptSnippet: "Show the complete draft for explicit approval",
			description: "Validate and show the complete proposed job to the user for approval.",
			parameters: draftSchema,
			execute: async (_id, params, signal, _onUpdate, ctx) => {
				const generation = ++this.generation;
				const sessionId = this.sessionId();
				const active = () =>
					!this.approved && !signal?.aborted && generation === this.generation && sessionId === this.sessionId();
				const stale = () => textResult("Proposal is no longer active; no approval sent.");
				if (!active()) return stale();
				const draft = structuredClone(params);
				if (!Value.Check(draftSchema, draft)) throw new Error("Invalid automation draft fields");
				if (!draft.name.trim()) throw new Error("Automation draft name is required");
				if (!draft.instructions.trim()) throw new Error("Automation instructions are required");
				if (!isAbsolute(draft.cwd) || !(await stat(draft.cwd)).isDirectory())
					throw new Error("Automation cwd must be an absolute existing directory");
				for (const role of ["orchestrator", "guard"] as const) {
					validateTools(role, draft[role].tools);
					await resolveAutomationModel(this.registry, draft[role]);
				}
				if (!active()) return stale();
				if (!ctx.hasUI) throw new Error("Approval requires an interactive selection");
				const text = `Name: ${draft.name}\nWorking directory: ${draft.cwd}\nOrchestrator: ${JSON.stringify(draft.orchestrator)}\nGuard: ${JSON.stringify(draft.guard)}\n\nInstructions:\n${draft.instructions}`;
				// Fence the literal draft so Markdown cannot hide or reinterpret any of it.
				let fenceLength = 3;
				for (const match of text.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, match[0].length + 1);
				const fence = "`".repeat(fenceLength);
				const result = await ctx.ui.ask(
					{
						title: "Automation draft",
						questions: [
							{
								question: `${fence}\n${text}\n${fence}`,
								options: ["Approve"],
								freeTextLabel: "Or describe the changes you want",
								multiline: true,
								required: true,
							},
						],
					},
					{ signal },
				);
				if (!active()) return stale();
				const answer = result?.answers[0];
				// Text is a revision request even if Approve was also selected.
				if (!answer?.skipped && answer?.customText?.trim()) {
					return textResult(`Not approved. The user requested these changes:\n${answer.customText}`);
				}
				if (!answer || answer.skipped || answer.selected.length !== 1 || answer.selected[0] !== "Approve") {
					return { ...textResult("No approval or changes submitted. Waiting for the user."), endTurn: true };
				}
				this.approved = true;
				this.onApproved(draft);
				// The host, not this tool, decides whether a run starts; claim only the handoff.
				return textResult("Approval sent to the host. The host reports any problem with starting here.");
			},
		};
	}
}
