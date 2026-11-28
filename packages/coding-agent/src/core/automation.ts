import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { guardPrompt, orchestratorPrompt, setupPrompt } from "./automation-prompts.js";
import type { ToolDefinition } from "./extensions/types.js";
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

export const automationSetupToolNames: readonly string[] = ["automation_options", "propose_automation"];
const prompts = { setup: setupPrompt, orchestrator: orchestratorPrompt, guard: guardPrompt };

function validateTools(role: "orchestrator" | "guard", tools: string[]) {
	if (!Array.isArray(tools) || !tools.every((name) => typeof name === "string")) {
		throw new Error(`Invalid tool list for ${role}`);
	}
	if (new Set(tools).size !== tools.length) throw new Error(`Duplicate tools for ${role}`);
	for (const name of tools) {
		if (automationSetupToolNames.includes(name)) throw new Error(`Setup-only tool ${name} cannot be used by ${role}`);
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
				"List exact provider/model IDs and normal tool names in this project. Both roles have the same options.",
			parameters: Type.Object({}),
			execute: async () => {
				const names = getToolNames();
				return textResult(
					JSON.stringify({
						models: this.registry.getAvailable().map(({ provider, id }) => ({ provider, model: id })),
						tools: { orchestrator: names, guard: names },
					}),
				);
			},
		};
		extras.propose_automation = this.proposalTool();
		return extras;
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
								options: ["Approve", "Request changes"],
								allowFreeText: false,
							},
						],
					},
					{ signal },
				);
				if (!active()) return stale();
				const answer = result?.answers[0];
				if (
					!answer ||
					answer.skipped ||
					answer.customText ||
					answer.selected.length !== 1 ||
					answer.selected[0] !== "Approve"
				)
					return textResult("Not approved. Propose a fresh complete draft for any revision.");
				this.approved = true;
				this.onApproved(draft);
				// The host, not this tool, decides whether a run starts; claim only the handoff.
				return textResult("Approval sent to the host. The host reports any problem with starting here.");
			},
		};
	}
}
