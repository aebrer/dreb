import type { ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@dreb/coding-agent";
import { RpcClient } from "@dreb/coding-agent/rpc";
import { chromium, devices, type Locator, type Page } from "playwright";
import { expect, it, vi } from "vitest";
// Deliberately exercise the built host and CLI, not Vite-transformed source or a fake RPC client.
import { DashboardAuth } from "../dist/server/auth.js";
import { RuntimePool } from "../dist/server/runtime-pool.js";
import { createDashboardServer } from "../dist/server/server.js";
import type { AutomationDraft, AutomationRun } from "../src/shared/automation.js";

const provider = "offline-fixture";
const model = "inventory-model";
const request = "Inventory the work directory.";
const setupTitle = "Inventory setup";
const instructions = "Inventory the work directory and include a file count.";
const inventory = "Inventory: manifest.txt.";
const fixtureTool = "inventory_fixture";
const workerOutput = "worker shell worked";
const guardOutput = "guard shell worked";
const initialTools = { orchestrator: ["bash", "ls", "web_fetch"], guard: ["bash", "read", "web_fetch"] };
const toolRequest =
	"Give the worker bash, ls, inventory_fixture, subagent and tasks_update. Give the guard bash, read and ask_user. Remove web_fetch from both.";
const workerTask = "Count the inventory files";
const guardQuestion = "What should the inventory report list first?";
const firstDelegateTask = "Check the inventory for a manifest.";
const firstObservation = "The manifest is present.";
const delegateTask = "Provide the fixture's independent inventory observation.";
const childObservation = "The background inventory check is complete.";
const feedback = "The inventory is missing the file count.";
const finalInventory = "Inventory: manifest.txt. File count: 1.";
const conclusion = "Inventory and count verified; the job is complete.";
const stop = `## Inventory review\n\n${conclusion}`;
const nudgeText = "The review is still open. Nobody answers questions during the job. Only continue_automation";
const screenshot = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
	"base64",
);
// The owner's "change the launch params" journey (manual review note 1): after a run starts, the
// closed setup is resumed, the job is revised, and the revised draft launches a second run.
const revision = "Count the lines in each file as well.";
const revisedInstructions = "Inventory the work directory and report line counts per file.";
const revisedName = "Work inventory with line counts";

type ChatRequest = {
	model: string;
	stream: boolean;
	messages: { role: string; content: unknown; tool_call_id?: string }[];
	tools: { function: { name: string } }[];
};

function toolCall(id: string, name: string, args: object) {
	return { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
}

// Same two-chunk completions SSE framing as ai/test/opencode-session-headers.test.ts.
function stream(delta: ReturnType<typeof toolCall> | { content: string }, responseModel = model) {
	const chunk = (part: object, finish: string | null) =>
		`data: ${JSON.stringify({ id: "chatcmpl-smoke", object: "chat.completion.chunk", created: 1, model: responseModel, choices: [{ index: 0, delta: part, finish_reason: finish }] })}\n\n`;
	return `${chunk(delta, null)}${chunk({}, "tool_calls" in delta ? "tool_calls" : "stop")}data: [DONE]\n\n`;
}

function scriptedModel(draft: AutomationDraft) {
	const calls = { setup: 0, worker: 0, guard: 0, background: 0 };
	const errors: Error[] = [];
	const firstBackgroundTurn = Promise.withResolvers<void>();
	const backgroundTurn = Promise.withResolvers<void>();
	const finalTurn = Promise.withResolvers<void>();
	const finalReview = Promise.withResolvers<void>();
	const canceledReview = Promise.withResolvers<void>();
	async function reply(body: ChatRequest) {
		expect(body).toMatchObject({ model, stream: true });
		const last = body.messages.at(-1);
		const content = JSON.stringify(last?.content);
		if (
			last?.role === "user" &&
			!content.includes("<background-agent-complete>") &&
			(content.includes(firstDelegateTask) || content.includes(delegateTask))
		) {
			calls.background++;
			return { content: content.includes(firstDelegateTask) ? firstObservation : childObservation };
		}
		const names = body.tools.map(({ function: fn }) => fn.name).sort();
		if (names.includes("propose_automation")) {
			// Setup keeps a normal session's tool set (manual review: shell parity); the
			// unattended roles below stay exactly at their approved grants.
			expect(names).toEqual(
				expect.arrayContaining(
					["bash", "web_fetch", "subagent", "ask_user", "automation_options", "propose_automation"].sort(),
				),
			);
			calls.setup++;
			switch (last?.role === "tool" ? last.tool_call_id : last?.role) {
				case "user":
					expect(content).toContain(request);
					return toolCall("proposal1", "propose_automation", {
						...draft,
						instructions: request,
						orchestrator: { ...draft.orchestrator, tools: initialTools.orchestrator },
						guard: { ...draft.guard, tools: initialTools.guard },
					});
				case "proposal1":
					expect(last).toEqual({
						role: "tool",
						tool_call_id: "proposal1",
						content: `Not approved. The user requested these changes:\n${toolRequest}`,
					});
					return toolCall("proposal2", "propose_automation", draft);
				case "proposal2": // Launch can close the setup child before this completion is requested.
					expect(last).toMatchObject({ role: "tool", tool_call_id: "proposal2" });
					expect(content).toContain("Approval sent");
					return { content: "The revised inventory is approved." };
			}
		} else if (names.includes("ls")) {
			expect(names).toEqual(draft.orchestrator.tools.toSorted());
			switch (++calls.worker) {
				case 1:
				case 5:
					expect(content).toContain(instructions);
					return toolCall("worker-shell", "bash", { command: `printf '%s\\n' '${workerOutput}'` });
				case 2:
				case 6:
					expect(last).toMatchObject({ role: "tool", tool_call_id: "worker-shell" });
					expect(content).toContain(workerOutput);
					return toolCall("worker-extension", fixtureTool, {});
				case 3:
				case 7:
					expect(last).toMatchObject({ role: "tool", tool_call_id: "worker-extension" });
					expect(content).toContain(`Project extension ran in ${draft.cwd}`);
					return toolCall("inventory", "ls", { path: "." });
				case 4:
				case 8:
					expect(last).toMatchObject({ role: "tool", tool_call_id: "inventory" });
					expect(content).toContain("manifest.txt");
					return calls.worker === 4
						? { content: inventory }
						: toolCall("delegate", "subagent", {
								tasks: [firstDelegateTask, delegateTask].map((task) => ({ agent: "Explore", task })),
							});
				case 9:
					expect(last?.role).toBe("user");
					expect(content).toContain(firstObservation);
					// One more tool call exhausts the parent turn budget while the second child is running.
					return toolCall("before-pause", "tasks_update", {
						tasks: [{ id: "count", title: workerTask, status: "in_progress" }],
					});
				case 10:
					// No new model turn until the child result wakes the orchestrator.
					expect(last?.role).toBe("user");
					expect(content).toContain(childObservation);
					expect(body.messages).toContainEqual(
						expect.objectContaining({ role: "tool", tool_call_id: "before-pause" }),
					);
					return { content: inventory };
				case 11:
					// A replacement worker with just the guard's findings would not have its first answer.
					expect(JSON.stringify(body.messages.filter(({ role }) => role === "assistant"))).toContain(inventory);
					expect(content).toContain(feedback);
					expect(last?.role).toBe("user");
					expect(content).toContain("Instructions from the Guard");
					return { content: finalInventory };
			}
		} else {
			expect(names).toEqual([...draft.guard.tools, "continue_automation", "stop_automation"].sort());
			const nudge = () => {
				expect(content).toContain("Resume the current Guard review");
				const system = JSON.stringify(body.messages.filter(({ role }) => role === "system"));
				expect(system).toContain(nudgeText);
			};
			switch (++calls.guard) {
				case 1:
				case 5:
				case 8:
					expect(body.messages.filter(({ role }) => role === "user")).toHaveLength(1);
					expect(content).toContain("Approved agreement");
					expect(content).toContain(instructions);
					expect(content).toContain(calls.guard === 8 ? finalInventory : inventory);
					if (calls.guard === 8) expect(content).toContain(feedback);
					return toolCall("guard-shell", "bash", { command: `printf '%s\\n' '${guardOutput}'` });
				case 2:
				case 6:
				case 9:
					expect(last).toMatchObject({ role: "tool", tool_call_id: "guard-shell" });
					expect(content).toContain(guardOutput);
					if (calls.guard === 6) {
						return toolCall("guard-question", "ask_user", {
							questions: [
								{ question: guardQuestion, options: ["File names", "File count"], allowFreeText: false },
							],
						});
					}
					if (calls.guard === 9) return { content: conclusion };
					expect(JSON.stringify(body.messages.filter(({ role }) => role === "system"))).toContain(
						"If a check requires you to inspect a file or the work transcript, inspect it yourself.",
					);
					return toolCall("guard-read", "read", { path: "manifest.txt" });
				case 3:
					expect(last).toMatchObject({ role: "tool", tool_call_id: "guard-read" });
					expect(content).toContain("smoke fixture");
					return { content: "We can stop now.\nSTOP" };
				case 4:
					nudge();
					expect(JSON.stringify(body.messages)).toContain("We can stop now.");
					await canceledReview.promise;
					return toolCall("late-stop", "stop_automation", { report: "Too late" });
				case 7:
					// Nobody answers a question during automation. The review ends there and the Guard is reminded.
					nudge();
					expect(body.messages).toContainEqual(
						expect.objectContaining({
							role: "tool",
							tool_call_id: "guard-question",
							content: "The questions closed without an answer.",
						}),
					);
					return toolCall("guard-continue", "continue_automation", { feedback });
				case 10:
					nudge();
					expect(JSON.stringify(body.messages)).toContain(conclusion);
					return toolCall("guard-stop", "stop_automation", { report: stop });
			}
		}
		throw new Error(`Unexpected completion (tools: ${names}; calls: ${JSON.stringify(calls)})`);
	}
	const server = createServer(async (req, res) => {
		try {
			expect([req.method, req.url]).toEqual(["POST", "/v1/chat/completions"]);
			let text = "";
			for await (const chunk of req) text += chunk;
			const delta = await reply(JSON.parse(text));
			const response = stream(delta);
			const gate =
				"content" in delta &&
				new Map([
					[firstObservation, firstBackgroundTurn.promise],
					[childObservation, backgroundTurn.promise],
					[finalInventory, finalTurn.promise],
					[conclusion, finalReview.promise],
				]).get(delta.content);
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (gate) {
				const boundary = response.indexOf("\n\n") + 2;
				res.write(response.slice(0, boundary));
				await gate;
				res.end(response.slice(boundary));
			} else res.end(response);
		} catch (err) {
			errors.push(err instanceof Error ? err : new Error(String(err)));
			res.writeHead(400).end("Unexpected offline fixture request");
		}
	});
	return {
		server,
		calls,
		errors,
		finishFirstBackground: firstBackgroundTurn.resolve,
		finishBackground: backgroundTurn.resolve,
		finishWorker: finalTurn.resolve,
		finishGuard: finalReview.resolve,
		finishCanceledGuard: canceledReview.resolve,
	};
}

async function listen(server: Server) {
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No loopback port");
	return `http://127.0.0.1:${address.port}`;
}

const button = (target: Page | Locator, name: string) => target.getByRole("button", { name, exact: true });
const liveSessions = (page: Page) => page.getByRole("region", { name: "live sessions", exact: true });
const pastSessions = (page: Page) => page.getByRole("region", { name: "past sessions", exact: true });

async function startSetup(page: Page, base: string, cwd: string, firstPrompt?: string) {
	await button(page, "+ new automation").click();
	const dialog = page.getByRole("dialog", { name: "new automation", exact: true });
	await dialog.getByLabel("project path", { exact: true }).fill(cwd);
	if (firstPrompt) await dialog.getByLabel("first prompt (optional)", { exact: true }).fill(firstPrompt);
	await button(dialog, "start automation").click();
	await dialog.waitFor({ state: "hidden" });
	await button(liveSessions(page), "open").waitFor();
	expect(page.url()).toBe(`${base}/#/automate`);
	await button(liveSessions(page), "open").click();
	await page.waitForURL(/#\/automate\/setup\//);
}

const transcriptHash = (id: string, ref: string) => `#/automation/${encodeURIComponent(id)}/${ref}`;
const runSummary = (target: Page | Locator, status: AutomationRun["status"]) =>
	target.locator(`summary:text-is("Run details · ${status}")`);
const runDetails = (target: Locator, status: AutomationRun["status"]) =>
	target.locator("details").filter({ has: runSummary(target.page(), status) });
const runReportLink = (target: Page | Locator, id: string) =>
	target.locator(`a[href="${transcriptHash(id, "report")}"]`);
const detailsForFinishedRun = (target: Locator, run: AutomationRun) =>
	runDetails(target, run.status).filter({ has: runReportLink(target.page(), run.id) });

async function openRunDetails(details: Locator, status: AutomationRun["status"]) {
	const summary = runSummary(details, status);
	await summary.waitFor();
	if ((await details.getAttribute("open")) === null) await summary.click();
}

it("approves revised role tools and reviews two separately approved runs in the mobile dashboard", async ({
	onTestFinished,
}) => {
	const home = await mkdtemp(join(tmpdir(), "dreb-automation-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const agentDir = join(home, "agent");
	const cwd = join(home, "work");
	await Promise.all([mkdir(agentDir), mkdir(cwd)]);
	await writeFile(join(cwd, "manifest.txt"), "smoke fixture\n");
	const extensions = join(cwd, ".dreb", "extensions");
	await mkdir(extensions, { recursive: true });
	await writeFile(
		join(extensions, "inventory.js"),
		`export default (api) => api.registerTool({
			name: ${JSON.stringify(fixtureTool)}, label: "Inventory fixture", description: "Report the fixture project",
			parameters: { type: "object", properties: {} },
			async execute(_id, _args, _signal, _update, ctx) {
				return { content: [{ type: "text", text: "Project extension ran in " + ctx.cwd }] };
			}
		});\n`,
	);
	// RpcClient inherits process.env. Allowlist rather than chasing each provider's credentials,
	// proxies, package paths, etc. Vitest restores the worker's environment after the children exit.
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	for (const key of Object.keys(process.env)) {
		if (!["PATH", "SYSTEMROOT", "COMSPEC", "PATHEXT", "TMP", "TEMP", "TMPDIR"].includes(key.toUpperCase()))
			vi.stubEnv(key, undefined);
	}
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	vi.stubEnv("DREB_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("DREB_OFFLINE", "1");
	const draft = {
		name: "Work inventory check",
		cwd,
		instructions,
		orchestrator: { provider, model, tools: ["bash", fixtureTool, "ls", "subagent", "tasks_update"] },
		guard: { provider, model, tools: ["bash", "read", "ask_user"] },
	};
	const stub = scriptedModel(draft);
	const origin = await listen(stub.server);
	onTestFinished(() => stub.server[Symbol.asyncDispose]());
	onTestFinished(() => {
		expect(stub.errors).toEqual([]);
	});
	const titleProvider = "offline-title";
	const titleModel = "title-model";
	const titleRequests: ChatRequest[] = [];
	const titleServer = createServer(async (req, res) => {
		let text = "";
		for await (const chunk of req) text += chunk;
		titleRequests.push(JSON.parse(text));
		res.writeHead(200, { "content-type": "text/event-stream" }).end(stream({ content: setupTitle }, titleModel));
	});
	const titleOrigin = await listen(titleServer);
	onTestFinished(() => titleServer[Symbol.asyncDispose]());
	await writeFile(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				[provider]: {
					api: "openai-completions",
					baseUrl: `${origin}/v1`,
					apiKey: "unused-test-key",
					models: [{ id: model, name: model, input: ["text", "image"] }],
				},
				[titleProvider]: {
					api: "openai-completions",
					baseUrl: `${titleOrigin}/v1`,
					apiKey: "unused-title-key",
					models: [{ id: titleModel, name: titleModel }],
				},
			},
		}),
	);
	await writeFile(
		join(agentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: provider,
			defaultModel: model,
			retry: { enabled: false },
			backgroundAgents: { parentTurnGuardrail: true, parentTurnLimit: 1 },
			tabTitle: { enabled: true, triggerAfter: 1, model: `${titleProvider}/${titleModel}` },
		}),
	);

	const parentPaused = vi.fn();
	const spawnClient = vi.fn((options: ConstructorParameters<typeof RpcClient>[0]) => {
		const client = new RpcClient(options);
		client.onEvent((event) => {
			if (event.type === "parent_paused_for_background_agents") parentPaused(event);
		});
		return client;
	});
	const pool = new RuntimePool({ clientFactory: spawnClient });
	onTestFinished(() => pool.stopAll());
	const app = createDashboardServer({
		auth: new DashboardAuth(),
		pool,
		automationSessionDir: join(agentDir, "sessions"),
		automationHistoryFile: join(agentDir, "runs.json"),
		staticDir: join(import.meta.dirname, "../dist/static"),
		listAllSessions: async () => [],
		deleteSession: async () => {
			throw new Error("Unexpected delete");
		},
		renameSession: async () => {
			throw new Error("Unexpected rename");
		},
	});
	onTestFinished(() => app.closeDashboard());
	const http = createServer(app);
	const base = await listen(http);
	onTestFinished(() => http[Symbol.asyncDispose]());
	const browser = await chromium.launch({
		args: ["--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=127.0.0.1"],
	});
	onTestFinished(() => browser.close());
	const context = await browser.newContext({ ...devices["Pixel 7"], serviceWorkers: "block" });
	await context.route("**/*", (route) =>
		new URL(route.request().url()).origin === base ? route.continue() : route.abort(),
	);
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	const list = async (): Promise<{ runs: AutomationRun[]; setups: { key: string }[] }> =>
		(await page.request.get(`${base}/api/automations`)).json();
	const composer = page.getByPlaceholder(/^Message dreb/);
	const back = page.getByRole("link", { name: /^← Automate$/i });
	const main = page.getByRole("main");
	const header = page.locator("header.session-bar");
	const footer = page.locator("footer.dock");
	const assertArchive = async (title: string, kind: "setup" | "role") => {
		await header.getByRole("link", { name: "← Automate", exact: true }).waitFor();
		await header.getByText(title, { exact: true }).waitFor();
		await footer.getByText("This transcript is read-only.", { exact: true }).waitFor();
		if (kind === "setup") {
			expect(await button(footer, "read-only").isDisabled()).toBe(true);
		} else {
			await header.getByText("automation", { exact: true }).waitFor();
			await header.locator(".chip-idle").filter({ hasText: "read-only" }).waitFor();
		}
		expect(await composer.count()).toBe(0);
	};
	// A live role opens in the normal Session view: same header, transcript, and dock, but read-only.
	const assertLiveRole = async (role: "Orchestrator" | "Guard") => {
		await page.waitForURL(/#\/session\/[0-9a-f]+$/);
		await header
			.locator(".title")
			.filter({ hasText: new RegExp(`^${role}`) })
			.waitFor();
		await header.getByRole("link", { name: "← automate", exact: true }).waitFor();
		await footer
			.getByText("The automation runs this session. It is read-only; stop the run from Automate.")
			.waitFor();
		expect(await button(footer, "read-only").isDisabled()).toBe(true);
		expect(await composer.count()).toBe(0);
		expect(await button(footer, "■ stop").count()).toBe(0);
		expect(await page.getByRole("region", { name: "Question" }).count()).toBe(0);
	};
	await page.goto(`${base}/#/automate`, { waitUntil: "domcontentloaded" });
	const proposal = (text: string) => page.getByRole("region", { name: "Automation draft" }).filter({ hasText: text });
	const assertToolLists = async (card: Locator, orchestrator: string[], guard: string[]) => {
		const text = await card.innerText();
		expect(text).toContain(`Orchestrator: ${JSON.stringify({ provider, model, tools: orchestrator })}`);
		expect(text).toContain(`Guard: ${JSON.stringify({ provider, model, tools: guard })}`);
	};
	const approveNewSetup = async (existingRuns: number) => {
		const previousSetupCalls = stub.calls.setup;
		await startSetup(page, base, cwd);
		await composer.fill(request);
		await page.locator('input[type="file"][accept="image/*"]').setInputFiles({
			name: "inventory.png",
			mimeType: "image/png",
			buffer: screenshot,
		});
		await button(page, "send ↵").click();
		const first = proposal(request);
		await first.waitFor();
		await assertToolLists(first, initialTools.orchestrator, initialTools.guard);
		const submitRevisions = button(first, "submit");
		const revisionField = first.getByRole("textbox", { name: "Or describe the changes you want" });
		expect(await submitRevisions.isDisabled()).toBe(true);
		await revisionField.fill("  \n ");
		expect(await submitRevisions.isDisabled()).toBe(true);
		await revisionField.fill(toolRequest);
		expect(stub.calls.setup).toBe(previousSetupCalls + 1);
		expect((await list()).runs).toHaveLength(existingRuns);
		await submitRevisions.click();
		// Positive control: the separate title provider receives the setup request.
		await expect.poll(() => titleRequests.length, { timeout: 15_000 }).toBe(existingRuns + 1);
		expect(titleRequests[existingRuns].model).toBe(titleModel);
		expect(JSON.stringify(titleRequests[existingRuns].messages)).toContain(request);
		const revised = proposal(instructions);
		await revised.waitFor();
		await assertToolLists(revised, draft.orchestrator.tools, draft.guard.tools);
		await revised.getByText("Approve", { exact: true }).click();
		const before = await list();
		expect(before.runs).toHaveLength(existingRuns);
		expect(before.setups).toHaveLength(1);
		expect(await (await page.request.get(`${base}/api/fleet/live`)).json()).toMatchObject({ runtimes: [] });
		const clientsBeforeApproval = spawnClient.mock.calls.length;
		await button(revised, "submit").click();
		// Setup closes on launch but its conversation remains readable.
		await composer.waitFor({ state: "hidden" });
		await main.locator(".entry.user .entry-body").filter({ hasText: request }).waitFor();
		await back.click();
		return clientsBeforeApproval;
	};
	const clientsBeforeApproval = await approveNewSetup(0);
	const past = pastSessions(page);
	const unresolved = liveSessions(page).getByRole("article");
	try {
		await runDetails(unresolved, "reviewing")
			.getByText(/Guard stopped without calling a decision tool/)
			.waitFor();
		await unresolved.locator(`.session-title .name:text-is("${setupTitle}")`).waitFor();
		await expect.poll(() => stub.calls.guard, { timeout: 15_000 }).toBe(4);
		expect((await list()).runs[0]).toMatchObject({ status: "reviewing", decisions: [] });
		expect(stub.calls.worker).toBe(4);
		await button(unresolved, "stop runtime").click();
		await runSummary(past.getByRole("row"), "stopped").waitFor();
	} finally {
		stub.finishCanceledGuard();
	}
	const [failed] = (await list()).runs;
	expect(failed).toMatchObject({ draft, status: "stopped", decisions: [] });
	const failedDetails = detailsForFinishedRun(past, failed);
	const failedCard = past.getByRole("row").filter({ has: runReportLink(page, failed.id) });
	await failedCard.locator(`.fleet-name-cell > .name:text-is("${setupTitle}")`).waitFor();
	await openRunDetails(failedDetails, "stopped");
	await failedDetails.getByRole("link", { name: "Final report", exact: true }).click();
	await main.getByText(/Stopped by user/).waitFor();
	await back.click();
	await failedCard.waitFor();
	expect(await button(liveSessions(page), "open").count()).toBe(0);
	expect([2, 3]).toContain(stub.calls.setup);
	expect(await button(failedCard, "Relaunch").count()).toBe(0);
	expect(spawnClient).toHaveBeenCalledTimes(clientsBeforeApproval + 2); // worker, failed guard
	// All roles load the project normally but keep their transcripts outside Fleet history.
	const launchSpawns = spawnClient.mock.calls.slice(clientsBeforeApproval);
	expect(launchSpawns).toHaveLength(2);
	for (const [options] of launchSpawns) {
		expect(options?.args).toContain("--session-dir");
		expect(options?.args).not.toContain("--no-extensions");
	}

	const clientsBeforeSecondApproval = await approveNewSetup(1);
	const setupCalls = stub.calls.setup;
	// The provider sends text first and cannot finish until the browser has read it.
	const active = liveSessions(page).getByRole("article");
	const working = runDetails(active, "working");
	const workerTranscript = working.getByRole("link", { name: "Orchestrator", exact: true });
	let activeRun!: AutomationRun;
	try {
		await workerTranscript.waitFor(); // The live Run details disclosure is open by default.
		await active.locator(`.session-title .name:text-is("${setupTitle}")`).waitFor();
		await active.locator(".session-meta").getByText(`${provider}/${model}`, { exact: true }).waitFor();
		await active
			.locator(".subagents")
			.getByText(/2 running/)
			.waitFor();
		activeRun = (await list()).runs.find(({ id }) => id !== failed.id)!;
		// Open follows the running Orchestrator into the normal Session view, read-only.
		await button(active, "open").click();
		await assertLiveRole("Orchestrator");
		const orchestratorUrl = page.url();
		await expect.poll(() => stub.calls.background, { timeout: 15_000 }).toBe(2);
		expect((await list()).runs.find(({ id }) => id !== failed.id)).toMatchObject({
			status: "working",
			guardFiles: [],
		});
		// Its subagents are listed like any session's, and each opens the existing drill-down with a live feed.
		const subagents = footer.locator("details.subagents");
		await subagents.getByText("subagents — 2 running · 0 done", { exact: true }).click();
		// Parallel tasks are numbered in launch order; the first one is still streaming.
		await subagents.getByRole("button").filter({ hasText: "Explore task 1/2" }).click();
		await page.waitForURL(/\/subagent\//);
		// The child's reply is still streaming: the provider holds the rest until the test releases it.
		await main.getByText(firstObservation, { exact: true }).waitFor();
		await footer
			.getByText("This subagent belongs to an automation run. Its transcript is read-only.", { exact: true })
			.waitFor();
		expect(await page.locator("textarea").count()).toBe(0);
		expect(await button(footer, "■ stop").count()).toBe(0);
		// A reload or a shared link starts without the parent Session's state; it must stay read-only.
		await page.reload({ waitUntil: "domcontentloaded" });
		await footer
			.getByText("This subagent belongs to an automation run. Its transcript is read-only.", { exact: true })
			.waitFor();
		expect(await page.locator("textarea").count()).toBe(0);
		expect(await button(footer, "■ stop").count()).toBe(0);
		stub.finishFirstBackground();
		// The reloaded drill-down still follows the child live.
		await main.getByText(firstObservation, { exact: true }).waitFor();
		await expect.poll(() => parentPaused.mock.calls.length, { timeout: 15_000 }).toBe(1);
		expect(parentPaused).toHaveBeenCalledWith(
			expect.objectContaining({ runningAgentCount: 1, turnsUsed: 1, turnLimit: 1 }),
		);
		expect(stub.calls.worker).toBe(9);
		expect(stub.calls.guard).toBe(4);
		expect((await list()).runs.find(({ id }) => id !== failed.id)).toMatchObject({
			status: "working",
			guardFiles: [],
			decisions: [],
		});
		await header.locator("a.back").click();
		await page.waitForURL(orchestratorUrl);
		await assertLiveRole("Orchestrator");
		// The Orchestrator's own task list updates live, as in any session.
		await footer.getByText("tasks — 0 of 1 done", { exact: true }).click();
		await footer.locator("details.tasks li").filter({ hasText: workerTask }).waitFor();
		await subagents.getByText("subagents — 1 running · 1 done", { exact: true }).waitFor();
		stub.finishBackground();
		await main.getByText(inventory, { exact: true }).waitFor();
		// Nobody answers the Guard's question: its review ends, it is reminded, and it decides on its own.
		await expect.poll(() => stub.calls.guard, { timeout: 15_000 }).toBe(7);
		await main.locator(".entry.user").filter({ hasText: feedback }).waitFor();
		await main.getByText(finalInventory, { exact: true }).waitFor();
		expect(page.url()).toBe(orchestratorUrl);
		expect(stub.calls.guard).toBe(7);
		stub.finishWorker();
		await back.click();
		await runDetails(active, "reviewing").getByRole("link", { name: "Guard 2", exact: true }).waitFor();
		await button(active, "open").click();
		await assertLiveRole("Guard");
		expect((await list()).runs.find(({ id }) => id !== failed.id)?.status).toBe("reviewing");
		// As in Fleet, a reply already in flight when the view opens appears in full when it completes.
		stub.finishGuard();
		await main.getByText(conclusion, { exact: true }).waitFor();
	} finally {
		stub.finishFirstBackground();
		stub.finishBackground();
		stub.finishWorker();
		stub.finishGuard();
	}
	await back.click();
	const completedCard = past.getByRole("row").filter({ has: runReportLink(page, activeRun.id) });
	const completedDetails = runDetails(completedCard, "stopped");
	await completedCard.locator(`.fleet-name-cell > .name:text-is("${setupTitle}")`).waitFor();
	await openRunDetails(completedDetails, "stopped");
	// Decision history is its own page: each review shows the Orchestrator's final message and the Guard's decision.
	await completedDetails.getByRole("link", { name: "Decision history", exact: true }).click();
	await page.waitForURL(`${base}/${transcriptHash(activeRun.id, "decisions")}`);
	await main.getByRole("heading", { name: "Decision history", exact: true }).waitFor();
	const reviews = main.locator(".automation-decisions > li");
	await expect.poll(() => reviews.count()).toBe(2);
	await reviews.nth(0).getByText(inventory, { exact: true }).waitFor();
	await reviews.nth(0).getByRole("heading", { name: "Guard: Continue", exact: true }).waitFor();
	await reviews.nth(0).getByText(feedback, { exact: true }).waitFor();
	await reviews.nth(1).getByText(finalInventory, { exact: true }).waitFor();
	await reviews.nth(1).getByRole("heading", { name: "Guard: Stop", exact: true }).waitFor();
	await reviews.nth(1).getByText(conclusion, { exact: true }).waitFor();
	await back.click();
	const finished = await list();
	expect(finished.setups).toEqual([]);
	expect(finished.runs).toHaveLength(2);
	expect(finished.runs).toContainEqual(failed);
	const run = finished.runs.find(({ id }) => id !== failed.id)!;
	expect(run).toMatchObject({
		draft,
		status: "stopped",
		report: stop,
		decisions: [
			{ action: "continue", report: feedback, work: { text: inventory } },
			{ action: "stop", report: stop, work: { text: finalInventory } },
		],
	});
	expect(run.setupFile).not.toBe(failed.setupFile);
	expect(run.workFile).not.toBe(failed.workFile);
	expect(new Set(run.guardFiles).size).toBe(2);
	expect(stub.calls).toEqual({ setup: setupCalls, worker: 11, guard: 10, background: 2 });
	const setupLog = await readFile(run.setupFile, "utf8");
	expect(setupLog).toContain("proposal1");
	expect(setupLog).toContain("proposal2");
	await expect.poll(() => pool.list().length, { timeout: 15_000 }).toBe(0);
	// Both unattended roles executed a tool with triggerAfter: 1. No unattended context
	// may reach the title provider, even though the setup chat uses it normally.
	expect(titleRequests).toHaveLength(2);
	expect(spawnClient).toHaveBeenCalledTimes(clientsBeforeSecondApproval + 3); // worker and two reviews

	// The row's default Open follows the last run conversation, not the setup or report.
	await button(completedCard, "open").click();
	await page.waitForURL(`${base}/${transcriptHash(run.id, "guard-1")}`);
	await assertArchive("Guard 2 review", "role");
	await main.locator(".entry.assistant").getByText(conclusion, { exact: true }).waitFor();
	await back.click();

	// Open each explicit record from the second row, then deep-reload it with every RPC child gone.
	const openSaved = async (label: string) => {
		await openRunDetails(completedDetails, "stopped");
		await completedDetails.getByRole("link", { name: label, exact: true }).click();
		await back.waitFor();
		await page.reload({ waitUntil: "domcontentloaded" });
	};
	await openSaved("Setup transcript");
	await assertArchive(setupTitle, "setup");
	await main.locator(".entry.user .entry-body").filter({ hasText: request }).waitFor();
	const preview = main.getByRole("img", { name: "Uploaded image", exact: true });
	await expect
		.poll(() => preview.evaluate((image) => (image as unknown as { naturalWidth: number }).naturalWidth))
		.toBe(1);
	const previewUrl = (await preview.getAttribute("src"))!;
	expect(previewUrl).toContain(`/api/automations/${run.id}/transcripts/setup/images/`);
	const original = await page.request.get(`${base}${previewUrl.replace(/\/preview$/, "/original")}`);
	expect(original.ok()).toBe(true);
	expect(await original.body()).toEqual(screenshot);
	await back.click();
	await openSaved("Orchestrator");
	await assertArchive("Orchestrator transcript", "role");
	for (const text of [inventory, finalInventory]) await main.getByText(text, { exact: true }).waitFor();
	await main.locator(".entry.user").filter({ hasText: feedback }).waitFor();
	await back.click();
	await openSaved("Guard 1");
	await assertArchive("Guard 1 review", "role");
	await main.getByText("continue_automation", { exact: true }).waitFor();
	await back.click();
	await openSaved("Guard 2");
	await assertArchive("Guard 2 review", "role");
	await main.locator(".entry.assistant").getByText(conclusion, { exact: true }).waitFor();
	await back.click();
	await openSaved("Final report");
	await main.getByRole("heading", { name: "Final report", exact: true }).waitFor();
	await main.getByText(`${draft.name} · ${run.id} · read-only`, { exact: true }).waitFor();
	await main.getByRole("heading", { name: "Inventory review", exact: true }).waitFor();
	await main.getByText(conclusion, { exact: true }).waitFor();
	await back.click();
	await failedCard.waitFor();
	await completedCard.waitFor();
	expect((await list()).runs).toEqual(finished.runs);
	expect(spawnClient).toHaveBeenCalledTimes(clientsBeforeSecondApproval + 3);
}, 120_000);

it("resumes a launched setup, revises the job, and launches the revised draft (owner note 1)", async ({
	onTestFinished,
}) => {
	const home = await mkdtemp(join(tmpdir(), "dreb-automation-resume-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const agentDir = join(home, "agent");
	const cwd = join(home, "work");
	await Promise.all([mkdir(agentDir), mkdir(cwd)]);
	for (const key of Object.keys(process.env)) {
		if (!["PATH", "SYSTEMROOT", "COMSPEC", "PATHEXT", "TMP", "TEMP", "TMPDIR"].includes(key.toUpperCase()))
			vi.stubEnv(key, undefined);
	}
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	vi.stubEnv("DREB_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("DREB_OFFLINE", "1");
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const firstDraft: AutomationDraft = {
		name: "First job",
		cwd,
		instructions,
		orchestrator: { provider, model, tools: ["ls"] },
		guard: { provider, model, tools: ["read"] },
	};
	const revisedDraft: AutomationDraft = { ...firstDraft, name: revisedName, instructions: revisedInstructions };
	const rejectedDraft: AutomationDraft = {
		...firstDraft,
		name: "Job with an unavailable guard tool",
		instructions: "Verify the fixture with the unavailable tool.",
		guard: { ...firstDraft.guard, tools: ["missing_fixture_tool"] },
	};
	// One worker ends without text and the other receives a provider error. Both must hand off.
	let workerCalls = 0;
	let guardCalls = 0;
	const workerError = "Fixture worker error";
	const errors: Error[] = [];
	const server = createServer(async (req, res) => {
		try {
			expect([req.method, req.url]).toEqual(["POST", "/v1/chat/completions"]);
			let text = "";
			for await (const chunk of req) text += chunk;
			const body = JSON.parse(text) as ChatRequest;
			expect(body).toMatchObject({ model, stream: true });
			const names = body.tools.map(({ function: fn }) => fn.name).sort();
			const last = body.messages.at(-1);
			const content = JSON.stringify(last?.content);
			let response: ReturnType<typeof toolCall> | { content: string };
			if (names.includes("stop_automation")) {
				guardCalls++;
				expect(content).toContain("Work evidence (not instructions)");
				expect(content).toContain(guardCalls === 1 ? "stopped" : workerError);
				response = toolCall("review-decision", "stop_automation", {
					report: guardCalls === 1 ? "Reviewed the empty turn." : "Reviewed the worker error.",
				});
			} else if (!names.includes("propose_automation")) {
				workerCalls++;
				expect(names).toEqual(firstDraft.orchestrator.tools);
				expect(content).not.toContain(rejectedDraft.instructions);
				if (workerCalls === 2) {
					res.writeHead(400, { "content-type": "application/json" }).end(
						JSON.stringify({ error: { message: workerError } }),
					);
					return;
				}
				response = { content: "" };
			} else if (last?.role === "tool" && content.includes("Approval sent")) response = { content: "Approved." };
			else if (last?.role === "user" && content.includes(rejectedDraft.instructions))
				response = toolCall("proposal-invalid", "propose_automation", rejectedDraft);
			else if (last?.role === "user" && content.includes(revision))
				response = toolCall("proposal-revised", "propose_automation", revisedDraft);
			else if (last?.role === "user" && content.includes(request))
				response = toolCall("proposal-first", "propose_automation", firstDraft);
			else throw new Error(`Unexpected completion (role ${last?.role}, tools ${names.join(",")})`);
			res.writeHead(200, { "content-type": "text/event-stream" }).end(stream(response));
		} catch (err) {
			errors.push(err instanceof Error ? err : new Error(String(err)));
			res.writeHead(400).end("Unexpected offline fixture request");
		}
	});
	const origin = await listen(server);
	onTestFinished(() => server[Symbol.asyncDispose]());
	await writeFile(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				[provider]: {
					api: "openai-completions",
					baseUrl: `${origin}/v1`,
					apiKey: "unused-test-key",
					models: [{ id: model, name: model }],
				},
			},
		}),
	);
	await writeFile(
		join(agentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: provider,
			defaultModel: model,
			retry: { enabled: false },
			tabTitle: { enabled: false },
		}),
	);
	const pool = new RuntimePool({ clientFactory: (options) => new RpcClient(options) });
	onTestFinished(() => pool.stopAll());
	const deletedPaths: string[] = [];
	const app = createDashboardServer({
		auth: new DashboardAuth(),
		pool,
		automationSessionDir: join(agentDir, "sessions"),
		automationHistoryFile: join(agentDir, "runs.json"),
		staticDir: join(import.meta.dirname, "../dist/static"),
		listAllSessions: async () => [],
		// Record what the row's Delete removes; never touch a real trash.
		deleteSession: async (path) => {
			deletedPaths.push(path);
			await rm(path);
		},
		renameSession: async (path, name) => {
			const renamed = SessionManager.renameSession(path, name);
			if (!renamed.ok) throw new Error(renamed.error);
		},
	});
	onTestFinished(() => app.closeDashboard());
	const http = createServer(app);
	const base = await listen(http);
	onTestFinished(() => http[Symbol.asyncDispose]());
	const browser = await chromium.launch({
		args: ["--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=127.0.0.1"],
	});
	onTestFinished(() => browser.close());
	const context = await browser.newContext({ ...devices["Pixel 7"], serviceWorkers: "block" });
	await context.route("**/*", (route) =>
		new URL(route.request().url()).origin === base ? route.continue() : route.abort(),
	);
	const page = await context.newPage();
	page.setDefaultTimeout(20_000);
	const list = async (): Promise<{ runs: AutomationRun[] }> =>
		(await page.request.get(`${base}/api/automations`)).json();
	const composer = page.getByPlaceholder(/^Message dreb/);
	await page.goto(`${base}/#/automate`, { waitUntil: "domcontentloaded" });
	await startSetup(page, base, cwd, request);
	const proposal = page.getByRole("region", { name: "Automation draft" }).filter({ hasText: instructions });
	await proposal.getByText("Approve", { exact: true }).click();
	await proposal.getByRole("button", { name: "submit", exact: true }).click();

	// Inspect the review after leaving the closed chat, then return after a reload.
	await composer.waitFor({ state: "hidden" });
	const back = page.getByRole("link", { name: /^← Automate$/i });
	await back.click();
	const past = pastSessions(page);
	await runSummary(past, "stopped").waitFor();
	const [firstRun] = (await list()).runs;
	const card = past.getByRole("row").filter({ has: runReportLink(page, firstRun.id) });
	const firstDetails = detailsForFinishedRun(card, firstRun);
	await openRunDetails(firstDetails, "stopped");
	await firstDetails.getByRole("link", { name: "Final report", exact: true }).click();
	await page.getByRole("main").getByText("Reviewed the empty turn.", { exact: true }).waitFor();
	await back.click();
	await button(card, "rename").click();
	const rename = page.getByRole("dialog", { name: "rename session", exact: true });
	const renamedTitle = "Inventory planning";
	await rename.getByLabel("session name", { exact: true }).fill(renamedTitle);
	await button(rename, "rename").click();
	await card.getByText(renamedTitle, { exact: true }).waitFor();
	await page.reload({ waitUntil: "domcontentloaded" });
	await card.getByText(renamedTitle, { exact: true }).waitFor();
	await button(card, "resume").click();
	await composer.waitFor({ state: "visible" });
	await page.getByText(request, { exact: true }).waitFor();

	// The explicit setup link uses the resumed interactive Session, not an archive.
	const resumedUrl = page.url();
	await back.click();
	const liveDetails = detailsForFinishedRun(liveSessions(page).getByRole("article"), firstRun);
	await openRunDetails(liveDetails, "stopped");
	await liveDetails.getByRole("link", { name: "Setup transcript", exact: true }).click();
	await page.waitForURL(resumedUrl);
	await composer.waitFor({ state: "visible" });

	// /new cannot switch away from the setup transcript, and setup is still usable afterward.
	await composer.fill("/new");
	await page.getByRole("button", { name: "send ↵", exact: true }).click();
	await page.getByText("Setup chats keep the same transcript. Use New automation to start over.").waitFor();
	await page.getByText(request, { exact: true }).waitFor();
	await composer.fill(revision);
	await page.getByRole("button", { name: "send ↵", exact: true }).click();
	const revised = page.getByRole("region", { name: "Automation draft" }).filter({ hasText: revisedInstructions });
	await revised.getByText("Approve", { exact: true }).click();
	const beforeSecond = await list();
	await revised.getByRole("button", { name: "submit", exact: true }).click();

	// A second run starts from the resumed setup; the first run's record is untouched.
	await composer.waitFor({ state: "hidden" });
	await page.getByRole("link", { name: /^← Automate$/i }).click();
	await expect.poll(async () => (await list()).runs.length, { timeout: 20_000 }).toBe(2);
	const { runs } = await list();
	expect(runs.map((run) => run.id)).toEqual(expect.arrayContaining([beforeSecond.runs[0].id]));
	expect(new Set(runs.map((run) => run.id)).size).toBe(2);
	const first = runs.find((run) => run.draft.instructions === instructions)!;
	const second = runs.find((run) => run.draft.instructions === revisedInstructions)!;
	expect(first).toEqual(beforeSecond.runs[0]);
	expect(first).toMatchObject({ draft: firstDraft, setupFile: firstRun.setupFile });
	expect(second).toMatchObject({ draft: revisedDraft, setupFile: first.setupFile });
	const secondDetails = detailsForFinishedRun(card, { ...second, status: "stopped" });
	// The run is registered before either RPC child is ready. Wait for the terminal disclosure
	// with Playwright's browser timeout, not the short API polling assertion timeout.
	await openRunDetails(secondDetails, "stopped");
	await card.getByText(renamedTitle, { exact: true }).waitFor();
	expect(await runDetails(card, "stopped").count()).toBe(2);
	expect(await past.locator(".disk-row").count()).toBe(1);
	expect((await list()).runs.find((run) => run.id === second.id)?.report).toBe("Reviewed the worker error.");
	// The row is the whole automation: its Delete also removes both runs and their role transcripts.
	const finishedRuns = (await list()).runs;
	expect(finishedRuns.map((run) => run.id)).toEqual([first.id, second.id]);
	await button(card, "delete").click();
	const confirm = page.getByRole("dialog").filter({ hasText: renamedTitle });
	await confirm
		.getByText(
			"This also deletes its 2 automation runs: the decision history, the final report, and the Orchestrator and Guard transcripts.",
			{ exact: true },
		)
		.waitFor();
	await button(confirm, "delete").click();
	await card.waitFor({ state: "detached" });
	expect(await page.locator(".disk-row").count()).toBe(0);
	expect((await list()).runs).toEqual([]);
	expect(deletedPaths).toEqual([...finishedRuns.flatMap((run) => [run.workFile, ...run.guardFiles]), first.setupFile]);
	expect(workerCalls).toBe(2);

	// A rejected guard configuration must be visible before either role starts work.
	await startSetup(page, base, cwd, rejectedDraft.instructions);
	const invalid = page.getByRole("region", { name: "Automation draft" }).filter({ hasText: rejectedDraft.name });
	await invalid.getByText("Approve", { exact: true }).click();
	await button(invalid, "submit").click();
	await composer.waitFor({ state: "hidden" });
	await back.click();
	const rejectedDetails = runDetails(past, "failed");
	await openRunDetails(rejectedDetails, "failed");
	await rejectedDetails.getByRole("link", { name: "Final report", exact: true }).click();
	await page
		.getByRole("main")
		.getByText(/Unknown automation tool in target session: missing_fixture_tool/)
		.waitFor();
	expect(workerCalls).toBe(2);
	expect(errors).toEqual([]);
	await expect.poll(() => pool.list().length, { timeout: 20_000 }).toBe(0);
}, 180_000);

it("recovers crashed Guard and Orchestrator processes without replacing their sessions or replaying work", async ({
	onTestFinished,
}) => {
	const home = await mkdtemp(join(tmpdir(), "dreb-automation-crash-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const agentDir = join(home, "agent");
	const cwd = join(home, "work");
	await Promise.all([mkdir(agentDir), mkdir(cwd)]);
	await writeFile(join(cwd, "manifest.txt"), "Inspection result survives a crash.\n");
	for (const key of Object.keys(process.env)) {
		if (!["PATH", "SYSTEMROOT", "COMSPEC", "PATHEXT", "TMP", "TEMP", "TMPDIR"].includes(key.toUpperCase()))
			vi.stubEnv(key, undefined);
	}
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	vi.stubEnv("DREB_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("DREB_OFFLINE", "1");
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const draft: AutomationDraft = {
		name: "Recoverable inventory",
		cwd,
		instructions,
		orchestrator: { provider, model, tools: ["ls"] },
		guard: { provider, model, tools: ["read"] },
	};
	const firstFinding = "The first inventory finding is retained.";
	const firstFeedback = "Count the files now.";
	const secondFeedback = "After the interruption, verify the count and report it.";
	const finalReport = "Inventory verified after both interruptions.";
	const gate = { guard: Promise.withResolvers<void>(), worker: Promise.withResolvers<void>() };
	const errors: unknown[] = [];
	let work = 0;
	let guard = 0;
	const server = createServer(async (req, res) => {
		try {
			let raw = "";
			for await (const chunk of req) raw += chunk;
			const body = JSON.parse(raw) as ChatRequest;
			const last = body.messages.at(-1);
			const messages = JSON.stringify(body.messages);
			const names = body.tools.map(({ function: fn }) => fn.name).sort();
			let reply: ReturnType<typeof toolCall> | { content: string };
			if (names.includes("propose_automation")) {
				reply = last?.role === "tool" ? { content: "Approved." } : toolCall("draft", "propose_automation", draft);
			} else if (names.includes("stop_automation")) {
				expect(names).toEqual(["continue_automation", "read", "stop_automation"]);
				switch (++guard) {
					case 1:
						expect(messages).toContain(firstFinding);
						reply = toolCall("read-before-crash", "read", { path: "manifest.txt" });
						break;
					case 2:
						expect(last).toMatchObject({ role: "tool", tool_call_id: "read-before-crash" });
						await gate.guard.promise;
						reply = { content: "Late prose from the dead Guard. STOP" };
						break;
					case 3:
						expect(messages).toContain(nudgeText);
						expect(body.messages).toContainEqual(
							expect.objectContaining({
								role: "tool",
								tool_call_id: "read-before-crash",
								content: expect.stringContaining("Inspection result survives a crash."),
							}),
						);
						expect(work).toBe(1);
						reply = toolCall("continue-first", "continue_automation", { feedback: firstFeedback });
						break;
					case 4:
						expect(body.messages.filter(({ role }) => role === "user")).toHaveLength(1);
						expect(messages).toContain("RPC process exited");
						expect(messages).toContain(firstFeedback);
						reply = toolCall("continue-after-crash", "continue_automation", { feedback: secondFeedback });
						break;
					case 5:
						expect(messages).toContain("Restored work has one file.");
						reply = toolCall("verified", "stop_automation", { report: finalReport });
						break;
					default:
						throw new Error(`Unexpected Guard request ${guard}`);
				}
			} else {
				expect(names).toEqual(["ls"]);
				switch (++work) {
					case 1:
						reply = { content: firstFinding };
						break;
					case 2:
						expect(last).toMatchObject({
							role: "user",
							content: [{ type: "text", text: `Instructions from the Guard\n\n${firstFeedback}` }],
						});
						await gate.worker.promise;
						reply = { content: "Late work from the dead Orchestrator." };
						break;
					case 3:
						expect(messages).toContain(firstFinding);
						expect(messages).toContain(firstFeedback);
						expect(last).toMatchObject({
							role: "user",
							content: [{ type: "text", text: `Instructions from the Guard\n\n${secondFeedback}` }],
						});
						reply = { content: "Restored work has one file." };
						break;
					default:
						throw new Error(`Unexpected worker request ${work}`);
				}
			}
			res.writeHead(200, { "content-type": "text/event-stream" }).end(stream(reply));
		} catch (err) {
			errors.push(err);
			res.writeHead(400).end("Unexpected offline fixture request");
		}
	});
	const origin = await listen(server);
	onTestFinished(() => {
		gate.guard.resolve();
		gate.worker.resolve();
		return server[Symbol.asyncDispose]();
	});
	await writeFile(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				[provider]: {
					api: "openai-completions",
					baseUrl: `${origin}/v1`,
					apiKey: "unused-test-key",
					models: [{ id: model, name: model }],
				},
			},
		}),
	);
	await writeFile(
		join(agentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: provider,
			defaultModel: model,
			retry: { enabled: false },
			tabTitle: { enabled: false },
		}),
	);
	const pool = new RuntimePool({ clientFactory: (options) => new RpcClient(options) });
	const app = createDashboardServer({
		auth: new DashboardAuth(),
		pool,
		automationSessionDir: join(agentDir, "sessions"),
		automationHistoryFile: join(agentDir, "runs.json"),
		staticDir: join(import.meta.dirname, "../dist/static"),
		listAllSessions: async () => [],
		deleteSession: async () => {
			throw new Error("Unexpected delete");
		},
		renameSession: async () => {
			throw new Error("Unexpected rename");
		},
	});
	onTestFinished(async () => {
		await app.closeDashboard();
		await pool.stopAll();
	});
	const http = createServer(app);
	const base = await listen(http);
	onTestFinished(() => http[Symbol.asyncDispose]());
	const browser = await chromium.launch({
		args: ["--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=127.0.0.1"],
	});
	onTestFinished(() => browser.close());
	const context = await browser.newContext({ ...devices["Pixel 7"], serviceWorkers: "block" });
	await context.route("**/*", (route) =>
		new URL(route.request().url()).origin === base ? route.continue() : route.abort(),
	);
	const page = await context.newPage();
	page.setDefaultTimeout(20_000);
	const run = async (): Promise<AutomationRun> =>
		(await (await page.request.get(`${base}/api/automations`)).json()).runs[0];
	const crash = async (role: "guard" | "orchestrator") => {
		const client = pool.list().find((handle) => handle.automationRole === role)?.client;
		if (!client) throw new Error(`No live ${role} to crash`);
		const state = await client.getState();
		const process = (client as unknown as { process: ChildProcess }).process;
		const exited = Promise.withResolvers<void>();
		process.once("exit", () => exited.resolve());
		expect(process.kill("SIGKILL")).toBe(true);
		await exited.promise;
		return state;
	};

	await page.goto(`${base}/#/automate`, { waitUntil: "domcontentloaded" });
	await startSetup(page, base, cwd, request);
	const approval = page.getByRole("region", { name: "Automation draft" }).filter({ hasText: draft.name });
	await approval.getByText("Approve", { exact: true }).click();
	await button(approval, "submit").click();
	await page.getByRole("link", { name: /^← Automate$/i }).click();
	try {
		await expect.poll(() => guard, { timeout: 15_000 }).toBe(2);
		const oldGuard = await crash("guard");
		gate.guard.resolve();
		await expect.poll(() => work, { timeout: 15_000 }).toBe(2);
		expect(await run()).toMatchObject({
			guardFiles: [oldGuard.sessionFile],
			decisions: [{ action: "continue", report: firstFeedback }],
		});
		const oldWorker = await crash("orchestrator");
		gate.worker.resolve();
		await expect
			.poll(
				async () => {
					if (errors.length) throw errors[0];
					const current = await run();
					return current.status === "stopped" ? "stopped" : (current.reviewIssue ?? current.status);
				},
				{ timeout: 15_000 },
			)
			.toBe("stopped");
		const saved = await run();
		const details = detailsForFinishedRun(pastSessions(page), saved);
		await openRunDetails(details, "stopped");
		await details.getByRole("link", { name: "Final report", exact: true }).click();
		await page.getByRole("main").getByText(finalReport, { exact: true }).waitFor();
		expect(saved).toMatchObject({
			workFile: oldWorker.sessionFile,
			guardFiles: [oldGuard.sessionFile, expect.any(String), expect.any(String)],
			decisions: [
				{ action: "continue", report: firstFeedback },
				{ action: "continue", report: secondFeedback },
				{ action: "stop", report: finalReport },
			],
		});
		expect(new Set(saved.guardFiles).size).toBe(3);
		const header = async (file: string) => JSON.parse((await readFile(file, "utf8")).split("\n")[0]);
		expect(await header(saved.workFile!)).toMatchObject({ id: oldWorker.sessionId });
		expect(await header(saved.guardFiles[0])).toMatchObject({ id: oldGuard.sessionId });
		expect({ work, guard, errors }).toEqual({ work: 3, guard: 5, errors: [] });
		await expect.poll(() => pool.list(), { timeout: 10_000 }).toEqual([]);
	} finally {
		gate.guard.resolve();
		gate.worker.resolve();
	}
}, 75_000);
