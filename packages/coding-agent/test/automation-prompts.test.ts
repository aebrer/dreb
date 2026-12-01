import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@dreb/agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import type { AutomationDraft } from "../src/core/automation.js";
import { guardPrompt, orchestratorPrompt, setupPrompt } from "../src/core/automation-prompts.js";
import type { ExtensionUIContext } from "../src/core/extensions/types.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createAllToolDefinitions } from "../src/core/tools/index.js";
import { lsToolDefinition } from "../src/core/tools/ls.js";
import { createFauxStreamFn, fauxModel } from "./test-harness.js";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.js";

// A setup chat keeps a normal session's full tool set; only the unattended roles are
// tool-bound. Mirror the session defaults exactly: builtins minus tmp_read, plus the
// session-only builtins and the setup extras, in registry order.
const setupToolNames = [
	...Object.keys(createAllToolDefinitions("/fixture")).filter(
		(name) => name !== "tmp_read" && name !== "skill" && name !== "tasks_update" && name !== "suggest_next",
	),
	"skill",
	"tasks_update",
	"suggest_next",
	"project_probe",
	"project_dialog",
	"automation_options",
	"propose_automation",
];

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
	vi.restoreAllMocks();
});

async function fixture(subagentsDisabled = false) {
	const cwd = mkdtempSync(join(tmpdir(), "automation-"));
	const models = join(cwd, "models.json");
	const writeModels = (prompt: string) =>
		writeFileSync(
			models,
			JSON.stringify({
				providers: {
					faux: {
						apiKey: "offline",
						baseUrl: fauxModel.baseUrl,
						api: fauxModel.api,
						models: [
							{ id: "worker/V1", systemPrompt: prompt },
							{ id: "guard/v2", appendSystemPrompt: prompt },
						],
					},
				},
			}),
		);
	writeModels("before registry refresh");
	const auth = AuthStorage.create(join(cwd, "auth.json"));
	auth.setRuntimeApiKey("faux", "offline");
	const registry = new ModelRegistry(auth, models);
	const override = vi.fn(lsToolDefinition.execute);
	const hook = vi.fn();
	const extensionsResult = await createTestExtensionsResult(
		[
			(api) => {
				api.registerTool({ ...lsToolDefinition, execute: override });
				api.registerTool({
					...lsToolDefinition,
					name: "project_probe",
					execute: async () => ({ content: [{ type: "text", text: "project probe ran" }], details: undefined }),
				});
				api.registerTool({
					...lsToolDefinition,
					name: "project_dialog",
					execute: async (_id, _params, _signal, _onUpdate, ctx) => {
						const confirmed = await ctx.ui.confirm("Ship?", "Ship it now?");
						return { content: [{ type: "text", text: `confirmed: ${confirmed}` }], details: undefined };
					},
				});
				api.on("before_agent_start", hook);
			},
		],
		cwd,
	);
	writeFileSync(
		join(cwd, "settings.json"),
		JSON.stringify({
			shellCommandPrefix: 'export AUTOMATION_PROBE="normal-shell"',
			...(subagentsDisabled && { backgroundAgents: { maxConcurrentSubagents: 0 } }),
		}),
	);
	const settingsManager = SettingsManager.create(cwd, cwd);
	const agent = new Agent({ initialState: { model: fauxModel }, streamFn: createFauxStreamFn(["ok"]).streamFn });
	const session = new AgentSession({
		agent,
		cwd,
		settingsManager,
		sessionManager: SessionManager.inMemory(),
		modelRegistry: registry,
		resourceLoader: createTestResourceLoader({ extensionsResult }),
		customTools: [
			{
				name: "ls",
				label: "SDK override",
				description: "SDK override",
				parameters: lsToolDefinition.parameters,
				execute: override,
			},
		],
	});
	cleanup.push(() => {
		session.dispose();
		rmSync(cwd, { recursive: true, force: true });
	});
	const draft: AutomationDraft = {
		cwd,
		name: "Stop at 9am job",
		instructions: '  Stop at 9am.\nKeep **literal** `markup` and "Approve".  ',
		orchestrator: { provider: "faux", model: "worker/V1", tools: ["ls", "edit", "write"] },
		guard: { provider: "faux", model: "guard/v2", tools: ["read", "web_fetch"] },
	};
	const approved = vi.fn<(draft: AutomationDraft) => void>();
	const ask = vi.fn<ExtensionUIContext["ask"]>();
	await session.bindExtensions({ uiContext: { ...session.extensionRunner!.getUIContext(), ask } });
	const call = (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
		const tool = agent.state.tools.find((entry) => entry.name === name)!;
		return tool.execute("call", args, signal);
	};
	const propose = (args = draft, signal?: AbortSignal) => call("propose_automation", args, signal);
	return { session, draft, approved, ask, call, propose, registry, writeModels, hook, override };
}

async function setup() {
	const f = await fixture();
	await f.session.configureAutomation({ role: "setup" }, f.approved);
	return f;
}

describe("automation role sessions", () => {
	it("asks setup to verify each proposed role can do its part before presenting a draft", async () => {
		const { session, call } = await setup();
		const options = (await call("automation_options", {})).content[0];
		if (options.type !== "text") throw new Error("Expected text options");
		const { tools } = JSON.parse(options.text);
		// Inventory with ls and an independent read check can use read-only grants.
		expect(tools.orchestrator).toContain("ls");
		expect(tools.guard).toContain("read");
		// Bash is available to either role, but a draft that doesn't grant it still needs a feasibility check.
		expect(tools.orchestrator).toContain("bash");
		expect(tools.guard).toContain("bash");
		const prompt = session.systemPrompt;
		expect(prompt).toContain("Check what each role can do with the tools in its proposed list.");
		expect(prompt).toContain("the reviewer can do the agreed checks, including checks for stop conditions");
		expect(prompt).toContain("Do not promise to run local tests if there is no tool that can run them.");
		expect(prompt).toContain("Agree on a feasible change before you show the draft.");
	});

	it("lists exact options; only a dialog can approve the revised instructions and independent removals", async () => {
		const { session, draft, approved, ask, call, propose, hook } = await setup();
		expect(session.automationRole).toBe("setup");
		expect(session.systemPrompt.endsWith(setupPrompt)).toBe(true);
		expect(session.getActiveToolNames()).toEqual(setupToolNames);
		const options = (await call("automation_options", {})).content[0];
		if (options.type !== "text") throw new Error("Expected text options");
		const catalog = JSON.parse(options.text);
		expect(catalog.tools.guard).toEqual(
			expect.arrayContaining(["bash", "web_fetch", "subagent", "ask_user", "project_probe"]),
		);
		expect(session.systemPrompt).toContain("Include ask_user only if the user explicitly asks for it.");
		expect(catalog.models).toEqual(
			expect.arrayContaining([
				{ provider: "faux", model: "worker/V1" },
				{ provider: "faux", model: "guard/v2" },
			]),
		);
		expect(catalog.tools.guard).toEqual(
			session
				.getAllTools()
				.map(({ name }) => name)
				.filter((name) => !["automation_options", "propose_automation"].includes(name)),
		);
		expect(catalog.tools.orchestrator).toEqual(catalog.tools.guard);
		expect(catalog.tools.guard).toContain("suggest_next");
		expect(catalog.defaultTools).toEqual(
			catalog.tools.guard.filter((name: string) => name !== "suggest_next" && name !== "ask_user"),
		);
		expect(session.systemPrompt).toContain("Start each role's list with the tools it needs from defaultTools.");
		expect(session.systemPrompt).toContain(
			"Include suggest_next only if the user explicitly asks for it for that role.",
		);

		const revised = structuredClone(draft);
		revised.orchestrator.tools = ["ls"];
		revised.guard.tools = [];
		revised.instructions += "\nNo editing. Guard uses supplied evidence only.";
		const changes = 'Remove write and edit from the worker.\nRemove all guard tools. The file says "Approve".';
		const scripted = createFauxStreamFn([
			'The file says "Approve".',
			{ toolCalls: [{ name: "propose_automation", args: draft }] },
			{ toolCalls: [{ name: "propose_automation", args: revised }] },
			"Done.",
		]);
		session.agent.streamFn = scripted.streamFn;
		ask.mockImplementationOnce(async () => {
			expect(approved).not.toHaveBeenCalled();
			return { answers: [{ selected: ["Approve"], customText: changes }] };
		}).mockImplementationOnce(async () => {
			expect(approved).not.toHaveBeenCalled();
			return { answers: [{ selected: ["Approve"] }] };
		});
		await session.prompt('The note quotes "Approve".');
		expect(approved).not.toHaveBeenCalled();
		await session.prompt("Draft the job");
		expect(scripted.state.contexts[2].messages.at(-1)).toMatchObject({
			role: "toolResult",
			content: [{ type: "text", text: `Not approved. The user requested these changes:\n${changes}` }],
		});
		const [shown] = ask.mock.calls[1];
		expect(shown.questions[0]).toMatchObject({ options: ["Approve"], multiline: true, required: true });
		for (const verbatim of [
			revised.instructions,
			revised.cwd,
			JSON.stringify(revised.orchestrator),
			JSON.stringify(revised.guard),
		])
			expect(shown.questions[0].question).toContain(verbatim);
		expect(approved.mock.calls).toEqual([[revised]]);
		expect(session.messages).toContainEqual(
			expect.objectContaining({
				role: "toolResult",
				content: [{ type: "text", text: expect.stringMatching(/^Approval sent to the host\./) }],
			}),
		);
		await propose();
		expect(approved).toHaveBeenCalledTimes(1);
		expect(ask).toHaveBeenCalledTimes(2);
		expect(hook).toHaveBeenCalled();
	});

	it.each([undefined, { answers: [{ selected: [], customText: " \n " }] }])(
		"ends the proposal turn without another model call when no answer was given (%j)",
		async (answer) => {
			const { session, draft, approved, ask } = await setup();
			const scripted = createFauxStreamFn([{ toolCalls: [{ name: "propose_automation", args: draft }] }]);
			session.agent.streamFn = scripted.streamFn;
			ask.mockResolvedValueOnce(answer);
			await session.prompt("Draft the job");
			expect(scripted.state.callCount).toBe(1);
			expect(approved).not.toHaveBeenCalled();
			expect(session.messages.at(-1)).toMatchObject({
				role: "toolResult",
				content: [{ type: "text", text: "No approval or changes submitted. Waiting for the user." }],
			});
		},
	);

	it("keeps the setup prompt last when settings.json replaces the model prompt on reload", async () => {
		const { session } = await setup();
		writeFileSync(
			join(session.cwd, "settings.json"),
			JSON.stringify({
				modelSettings: {
					[`${fauxModel.provider}/${fauxModel.id}`]: { systemPrompt: "Setup replacement" },
				},
			}),
		);
		await session.reload();
		// A setup chat can narrow its tool set like any session; the setup-only tools stay.
		session.setActiveToolsByName(["bash"]);
		expect(session.getActiveToolNames()).toEqual(["bash", "automation_options", "propose_automation"]);
		session.setActiveToolsByName(["read", "grep", "find", "ls"]);
		const scripted = createFauxStreamFn(["ok"]);
		session.agent.streamFn = scripted.streamFn;
		await session.prompt("What can we automate?");
		expect(scripted.state.contexts[0].systemPrompt).toContain("Setup replacement");
		expect(scripted.state.contexts[0].systemPrompt?.endsWith(setupPrompt)).toBe(true);
		// A settings reload keeps the setup chat's selection (like any session); the setup-only
		// tools stay active even when the user has narrowed the set to read-only inspection.
		expect(scripted.state.contexts[0].tools?.map((t) => t.name)).toEqual([
			"read",
			"grep",
			"find",
			"ls",
			"automation_options",
			"propose_automation",
		]);
	});

	it("rejects invalid drafts before opening any dialog", async () => {
		const { draft, propose, ask, approved, registry } = await setup();
		for (const invalid of [
			{ instructions: " \t" },
			{ name: "   " },
			{ cwd: "." },
			{ cwd: join(draft.cwd, "missing") },
			{ cwd: join(draft.cwd, "models.json") },
			{ guard: { ...draft.guard, provider: "missing" } },
			{ orchestrator: { ...draft.orchestrator, model: "worker/v1" } },
			{ orchestrator: { ...draft.orchestrator, tools: ["automation_options"] } },
			{ guard: { ...draft.guard, tools: ["propose_automation"] } },
			{ orchestrator: { ...draft.orchestrator, tools: ["ls", "ls"] } },
		])
			await expect(propose({ ...draft, ...invalid })).rejects.toThrow();
		vi.spyOn(registry, "getApiKey").mockResolvedValue(undefined);
		await expect(propose()).rejects.toThrow(/credentials/);
		expect(ask).not.toHaveBeenCalled();
		expect(approved).not.toHaveBeenCalled();
	});

	it.each(["invalidate", "session", "abort", "signal", "revision"])(
		"discards stale selection after %s",
		async (reason) => {
			const { session, draft, propose, ask, approved, registry } = await setup();
			const entered = Promise.withResolvers<void>();
			const dialog = Promise.withResolvers<{ answers: [{ selected: string[] }] }>();
			ask.mockImplementationOnce(() => {
				entered.resolve();
				return dialog.promise;
			});
			const controller = new AbortController();
			const old = propose(draft, controller.signal);
			await entered.promise;
			const validating = Promise.withResolvers<string>();
			let revision: Promise<unknown> | undefined;
			switch (reason) {
				case "invalidate":
					session.invalidateAutomationDraft();
					break;
				case "session":
					session.sessionManager.newSession();
					break;
				case "abort":
					await session.abort();
					break;
				case "signal":
					controller.abort();
					break;
				case "revision":
					vi.spyOn(registry, "getApiKey").mockImplementationOnce(() => validating.promise);
					revision = propose({ ...draft, instructions: "Supersede now, not after credentials resolve" });
					break;
			}
			dialog.resolve({ answers: [{ selected: ["Approve"] }] });
			await old;
			expect(approved).not.toHaveBeenCalled();
			validating.resolve("offline");
			await revision;
			expect(approved).not.toHaveBeenCalled();
		},
	);

	it.each(["orchestrator", "guard"] as const)(
		"keeps the exact %s grant after refresh and runs the normal tools",
		async (role) => {
			const { session, draft, approved, writeModels, hook } = await fixture();
			const normalTools = session.getAllTools();
			const spec = draft[role];
			spec.tools = role === "guard" ? ["read", "bash", "suggest_next"] : ["bash", "project_probe", "suggest_next"];
			const extras = role === "guard" ? ["stop_automation", "continue_automation"] : [];
			const expected = [...spec.tools, ...extras];
			const persisted = vi.spyOn(session.settingsManager, "setDefaultModelAndProvider");
			await session.configureAutomation({ role, ...spec }, approved);
			expect(session.model?.id).toBe(spec.model);
			expect(session.systemPrompt).toContain("before registry refresh");
			expect(persisted).not.toHaveBeenCalled();
			await expect(session.configureAutomation({ role: "setup" }, approved)).rejects.toThrow(/configured/);
			spec.tools.push("edit");
			session.setActiveToolsByName(["subagent", "edit", "web_fetch", "propose_automation"]);
			expect(session.getActiveToolNames()).toEqual(expected);
			writeModels("after registry refresh");
			await session.reload();
			session.setActiveToolsByName([]);
			expect(session.getAllTools().filter(({ name }) => !extras.includes(name))).toEqual(normalTools);
			expect(session.getActiveToolNames()).toEqual(expected);
			expect(session.systemPrompt).not.toContain("before registry refresh");
			expect(session.systemPrompt).toContain("after registry refresh");
			expect(session.systemPrompt.endsWith(role === "guard" ? guardPrompt : orchestratorPrompt)).toBe(true);

			const scripted = createFauxStreamFn([
				{ toolCalls: [{ name: "bash", args: { command: 'printf "%s:%s" "$AUTOMATION_PROBE" "$PWD"' } }] },
				...(role === "orchestrator" ? [{ toolCalls: [{ name: "project_probe", args: {} }] }] : []),
				"Finished",
			]);
			session.agent.streamFn = scripted.streamFn;
			await expect(session.automationTurn("Inspect")).resolves.toMatchObject({ text: "Finished" });
			for (const context of scripted.state.contexts) {
				expect(context.tools?.map((tool) => tool.name)).toEqual(expected);
				expect(context.systemPrompt).toContain("Nobody answers questions during the job.");
			}
			const result = (toolName: string, text: string) =>
				expect.objectContaining({
					role: "toolResult",
					toolName,
					isError: false,
					content: [{ type: "text", text: expect.stringContaining(text) }],
				});
			expect(session.messages).toContainEqual(result("bash", `normal-shell:${session.cwd}`));
			if (role === "orchestrator")
				expect(session.messages).toContainEqual(result("project_probe", "project probe ran"));
			expect(hook).toHaveBeenCalled();
		},
	);

	it.each(["orchestrator", "guard"] as const)(
		"never asks a person during a %s turn: a dialog ends the turn and is reported",
		async (role) => {
			const { session, draft, approved, ask } = await fixture();
			const confirm = vi.fn<ExtensionUIContext["confirm"]>();
			const host = session.extensionRunner!.getUIContext();
			await session.bindExtensions({ uiContext: { ...host, ask, confirm } });
			await session.configureAutomation({ role, ...draft[role], tools: ["ask_user", "project_dialog"] }, approved);
			// Display-only calls still reach the host.
			expect(session.extensionRunner!.getUIContext().notify).toBe(host.notify);
			const question = { question: "Keep the cache?", options: ["Yes", "No"] };
			const scripted = createFauxStreamFn([
				{ toolCalls: [{ name: "ask_user", args: { questions: [question] } }] },
				"never requested",
				{ toolCalls: [{ name: "project_dialog", args: {} }] },
				"never requested either",
			]);
			session.agent.streamFn = scripted.streamFn;
			await expect(session.automationTurn("Start")).resolves.toEqual({
				inputRequests: [{ method: "ask", questions: [{ ...question, title: undefined }] }],
			});
			expect(scripted.state.callCount).toBe(1);
			expect(session.messages.at(-1)).toMatchObject({
				role: "toolResult",
				toolName: "ask_user",
				content: [{ type: "text", text: "The questions closed without an answer." }],
			});
			scripted.state.callCount = 2;
			await expect(session.automationTurn("Next", role === "orchestrator")).resolves.toEqual({
				inputRequests: [{ method: "confirm", title: "Ship?", message: "Ship it now?" }],
			});
			expect(scripted.state.callCount).toBe(3);
			expect(session.messages.at(-1)).toMatchObject({
				role: "toolResult",
				toolName: "project_dialog",
				content: [{ type: "text", text: "confirmed: false" }],
			});
			expect(ask).not.toHaveBeenCalled();
			expect(confirm).not.toHaveBeenCalled();
		},
	);

	it("tells each role that nobody answers questions during the job", () => {
		for (const prompt of [orchestratorPrompt, guardPrompt]) expect(prompt).toContain("Nobody answers questions");
		expect(orchestratorPrompt).toContain("The Guard's answer comes in its instructions.");
		expect(guardPrompt).toContain("nobody answers it and the review stays open");
		expect(setupPrompt).toContain("Nobody answers the worker or the reviewer during the job.");
		expect(setupPrompt).not.toMatch(/live answer|can answer when needed/);
	});

	it("offers no normally disabled tools and validates names only in the target session", async () => {
		const { session: setupSession, approved, ask, call, draft, propose } = await fixture(true);
		await setupSession.configureAutomation({ role: "setup" }, approved);
		const options = (await call("automation_options", {})).content[0];
		if (options.type !== "text") throw new Error("Expected text options");
		const { tools } = JSON.parse(options.text);
		expect(setupSession.getAllTools().map(({ name }) => name)).toContain("subagent");
		expect(tools.guard).not.toContain("subagent");
		expect(tools.orchestrator).toEqual(tools.guard);

		const { session: target } = await fixture(true);
		const guard = { ...draft.guard, tools: ["target_project_tool"] };
		ask.mockResolvedValueOnce({ answers: [{ selected: ["Approve"] }] });
		await propose({ ...draft, cwd: target.cwd, guard });
		expect(approved).toHaveBeenCalledWith(expect.objectContaining({ guard }));
		await expect(target.configureAutomation({ role: "guard", ...guard }, approved)).rejects.toThrow(
			/Unknown automation tool in target session: target_project_tool/,
		);
		await expect(
			target.configureAutomation({ role: "guard", ...guard, tools: ["subagent"] }, approved),
		).rejects.toThrow(/Automation tool is disabled in target session: subagent/);
		expect(target.automationRole).toBeUndefined();
		expect(target.model?.id).toBe(fauxModel.id);
		expect(target.messages).toEqual([]);
	});

	it("requires exact authenticated model, a fresh idle session and only one configure", async () => {
		const { session, draft, approved, registry } = await fixture();
		const options = { role: "guard" as const, ...draft.guard };
		await expect(session.configureAutomation({ ...options, model: "v2" }, approved)).rejects.toThrow(/model/);
		vi.spyOn(registry, "getApiKey").mockResolvedValueOnce(undefined);
		await expect(session.configureAutomation(options, approved)).rejects.toThrow(/credentials/);
		expect(session.automationRole).toBeUndefined();
		const key = Promise.withResolvers<string>();
		vi.spyOn(registry, "getApiKey").mockImplementationOnce(() => key.promise);
		const configuring = session.configureAutomation(options, approved);
		await expect(session.configureAutomation({ role: "setup" }, approved)).rejects.toThrow();
		session.agent.appendMessage({ role: "user", content: "not fresh", timestamp: Date.now() });
		key.resolve("offline");
		await expect(configuring).rejects.toThrow(/fresh idle/);
		await expect(session.configureAutomation({ role: "setup" }, approved)).rejects.toThrow(/fresh idle/);
		expect(session.model?.id).toBe(fauxModel.id);
	});
});
