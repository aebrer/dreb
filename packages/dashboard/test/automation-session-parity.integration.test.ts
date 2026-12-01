import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@dreb/coding-agent";
import { chromium, devices, type Locator, type Page } from "playwright";
import { expect, it, type TestContext, vi } from "vitest";
import { DashboardAuth } from "../dist/server/auth.js";
import { RuntimePool } from "../dist/server/runtime-pool.js";
import { createDashboardServer } from "../dist/server/server.js";
import type { AutomationRun } from "../src/shared/automation.js";
import type { FleetDto, RuntimeInfoDto, SessionInfoDto } from "../src/shared/protocol.js";

const vendor = "offline-fixture";
const first = "model-a";
const alternate = "model-b";
const unscoped = "model-c";
const question = "Remember the inventory task.";
const answer = "Inventory task recorded.";
const followUp = "Which task did we record?";
const recall = "We recorded the inventory task.";
const projectTool = "inventory_project_dir";
const projectResult = (cwd: string) => `Fixture project: ${cwd}`;
const button = (target: Page | Locator, name: string) => target.getByRole("button", { name, exact: true });
const live = (page: Page) => page.getByRole("region", { name: "live sessions", exact: true });
const past = (page: Page) => page.getByRole("region", { name: "past sessions", exact: true });
const overflow = (page: Page) => button(page, "⋯").click();
const createdRuntime = (page: Page, base: string) =>
	page.waitForResponse(
		(response) => response.url() === `${base}/api/runtimes` && response.request().method() === "POST",
	);

type Inventory = { setups: RuntimeInfoDto[]; diskSetups: SessionInfoDto[]; runs: AutomationRun[] };

async function listen(server: Server) {
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("Missing loopback port");
	return `http://127.0.0.1:${addr.port}`;
}

// Check what the resumed agent actually sends, not a UI label or the catalog of available tools.
function modelServer(cwd: string, errors: unknown[]) {
	return createServer(async (req, res) => {
		try {
			expect([req.method, req.url]).toEqual(["POST", "/v1/chat/completions"]);
			let body = "";
			for await (const chunk of req) body += chunk;
			const { model, stream, messages, tools } = JSON.parse(body);
			expect({ model, stream }).toEqual({ model: first, stream: true });
			// A setup chat sends a normal session's tools (manual review: shell parity),
			// not the old read-only subset. Exact names are pinned in the unit suite.
			expect(tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(
				expect.arrayContaining(
					["bash", "web_fetch", "subagent", "ask_user", "automation_options", "propose_automation"].sort(),
				),
			);
			expect(tools.map((t: { function: { name: string } }) => t.function.name)).toContain(projectTool);
			const last = messages.at(-1);
			const resumed = JSON.stringify(last.content).includes(followUp);
			if (resumed) {
				expect(messages).toContainEqual(expect.objectContaining({ role: "assistant", content: answer }));
			} else if (last.role === "tool") {
				expect(last.tool_call_id).toBe("project-dir");
				expect(JSON.stringify(last.content)).toContain(projectResult(cwd));
			} else {
				expect(JSON.stringify(last)).toContain(question);
			}
			const frame = (delta: object, finish: string | null) =>
				`data: ${JSON.stringify({
					id: "chatcmpl-parity",
					object: "chat.completion.chunk",
					created: 1,
					model,
					choices: [{ index: 0, delta, finish_reason: finish }],
				})}\n\n`;
			const tool = !resumed && last.role !== "tool";
			const delta = tool
				? {
						tool_calls: [
							{
								index: 0,
								id: "project-dir",
								type: "function",
								function: { name: projectTool, arguments: "{}" },
							},
						],
					}
				: { content: resumed ? recall : answer };
			res.writeHead(200, { "content-type": "text/event-stream" }).end(
				`${frame(delta, null)}${frame({}, tool ? "tool_calls" : "stop")}data: [DONE]\n\n`,
			);
		} catch (err) {
			errors.push(err);
			res.writeHead(400).end(String(err));
		}
	});
}

async function setup({ onTestFinished }: TestContext) {
	// Fleet groups everything under /tmp together. Use a distinct project group to test its prefill.
	const home = await mkdtemp(join(homedir(), ".dreb-mobile-automation-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const agentDir = join(home, "agent");
	const cwd = join(home, "work");
	const other = join(home, "other");
	const extensions = join(cwd, ".dreb", "extensions");
	await Promise.all([mkdir(agentDir), mkdir(extensions, { recursive: true }), mkdir(other)]);
	await writeFile(
		join(extensions, "project-dir.js"),
		`export default (api) => api.registerTool({
			name: ${JSON.stringify(projectTool)}, label: "Fixture project", description: "Report the current project directory",
			parameters: { type: "object", properties: {} },
			async execute(_id, _args, _signal, _update, ctx) {
				return { content: [{ type: "text", text: "Fixture project: " + ctx.cwd }] };
			}
		});\n`,
	);
	// As in automation.integration.test.ts, RPC children inherit only OS essentials, never host credentials.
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
	const errors: unknown[] = [];
	onTestFinished(() => {
		expect(errors).toEqual([]);
	});
	const model = modelServer(cwd, errors);
	const origin = await listen(model);
	onTestFinished(() => model[Symbol.asyncDispose]());
	await writeFile(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				[vendor]: {
					api: "openai-completions",
					baseUrl: `${origin}/v1`,
					apiKey: "unused-test-key",
					models: [first, alternate, unscoped].map((id) => ({ id, name: id, reasoning: true })),
				},
			},
		}),
	);
	await writeFile(
		join(agentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: vendor,
			defaultModel: first,
			defaultThinkingLevel: "low",
			enabledModels: [first, alternate].map((id) => `${vendor}/${id}`),
			retry: { enabled: false },
			tabTitle: { enabled: false },
		}),
	);

	async function openDashboard() {
		const pool = new RuntimePool();
		const app = createDashboardServer({
			auth: new DashboardAuth(),
			pool,
			automationSessionDir: join(agentDir, "automation", "sessions"),
			automationHistoryFile: join(agentDir, "automation", "history.json"),
			staticDir: join(import.meta.dirname, "../dist/static"),
			listAllSessions: () => SessionManager.listAllMetadata(),
			deleteSession: (path) => SessionManager.deleteSession(path),
			renameSession: async (path, name) => SessionManager.renameSession(path, name),
		});
		const http = createServer(app);
		let stopped: Promise<void> | undefined;
		const close = () => {
			stopped ??= (async () => {
				const drained = http[Symbol.asyncDispose]();
				http.closeAllConnections(); // The UI can hold an open SSE connection.
				await drained;
				await app.closeDashboard();
				await pool.stopAll();
			})();
			return stopped;
		};
		onTestFinished(close);
		return { base: await listen(http), pool, close };
	}
	let dashboard = await openDashboard();
	const browser = await chromium.launch({
		args: ["--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=127.0.0.1"],
	});
	onTestFinished(() => browser.close());
	const context = await browser.newContext({ ...devices["Pixel 7"], serviceWorkers: "block" });
	await context.route("**/*", (route) =>
		new URL(route.request().url()).origin === dashboard.base ? route.continue() : route.abort(),
	);
	const page = await context.newPage();
	page.setDefaultTimeout(12_000);
	const gotoAutomate = () => page.goto(`${dashboard.base}/#/automate`, { waitUntil: "domcontentloaded" });
	await gotoAutomate();
	await button(page, "+ new automation").click();
	await page
		.getByRole("dialog", { name: "new automation", exact: true })
		.getByLabel("project path", { exact: true })
		.fill(cwd);
	const { key } = await startSetup(page, dashboard.base, cwd);
	return {
		page,
		key,
		cwd,
		other,
		...dashboard,
		async restart() {
			await page.goto("about:blank");
			await dashboard.close();
			dashboard = await openDashboard();
			await gotoAutomate();
			return dashboard.base;
		},
	};
}

async function startSetup(page: Page, base: string, cwd: string) {
	const dialog = page.getByRole("dialog", { name: "new automation", exact: true });
	const [created] = await Promise.all([createdRuntime(page, base), button(dialog, "start automation").click()]);
	expect(created.request().method()).toBe("POST");
	expect(created.request().postDataJSON()).toEqual({ cwd, automationSetup: true });
	expect(created.ok(), await created.text()).toBe(true);
	const info = (await created.json()) as RuntimeInfoDto;
	expect(info.cwd).toBe(cwd);
	await dialog.waitFor({ state: "hidden" });
	const card = live(page)
		.getByRole("article")
		.filter({ has: page.getByText(cwd.replace(/^\/home\/[^/]+/, "~"), { exact: true }) });
	await button(card, "open").waitFor();
	expect(page.url()).toBe(`${base}/#/automate`);
	await button(card, "open").click();
	await page.waitForURL(`${base}/#/automate/setup/${info.key}`);
	return info;
}

async function send(page: Page, message: string, reply: string) {
	await page.getByPlaceholder("Message dreb…", { exact: true }).fill(message);
	await button(page, "send ↵").click();
	await page.getByText(reply, { exact: true }).waitFor();
}

async function stopSetup(page: Page) {
	await overflow(page);
	await button(page, "stop runtime").click();
	const banner = page.locator('[data-banner-key="closed"]');
	await banner.waitFor();
	return banner;
}

const inventory = async (page: Page, base: string): Promise<Inventory> =>
	(await page.request.get(`${base}/api/automations`)).json();

it("shows scoped models and persists mobile setup model and thinking changes across reload", async (ctx) => {
	const { page, pool, key } = await setup(ctx);
	const client = pool.get(key)!.client;
	const current = (id: string, thinkingLevel: string) => ({ model: { provider: vendor, id }, thinkingLevel });
	expect(await client.getState()).toMatchObject(current(first, "low"));
	const model = (id: string) => button(page, `model: ${vendor}/${id}`);
	const think = (level: string) => button(page, `think: ${level}`);
	await overflow(page);
	const mobileSettings = page.getByRole("button", { name: /^(model|think):/ });
	await expect
		.poll(() => mobileSettings.allTextContents(), { timeout: 2_000 })
		.toEqual([`model: ${vendor}/${first}`, "think: low"]);
	await model(first).click();
	const picker = page.getByRole("dialog", { name: "select model" });
	await picker.getByRole("tab", { name: "scoped", selected: true }).waitFor();
	const ids = picker.locator(".model-row .model-id");
	expect((await ids.allTextContents()).sort()).toEqual([first, alternate]);
	await picker.getByRole("tab", { name: "all" }).click();
	await picker.getByPlaceholder("search models…").fill(vendor);
	await ids.filter({ hasText: unscoped }).waitFor();
	await picker.getByRole("tab", { name: "scoped" }).click();
	await picker
		.locator(".model-row")
		.filter({ has: page.locator(".model-id", { hasText: alternate }) })
		.click();
	await model(alternate).waitFor();
	await think("low").click();
	await think("medium").waitFor();
	expect(await client.getState()).toMatchObject(current(alternate, "medium"));
	await page.reload({ waitUntil: "domcontentloaded" });
	await overflow(page);
	await model(alternate).waitFor();
	await think("medium").waitFor();
	expect(await client.getState()).toMatchObject(current(alternate, "medium"));
}, 45_000);

it("resumes the saved setup chat under Automate with setup tools, including in another directory", async (ctx) => {
	const { page, base, key, cwd, other, pool } = await setup(ctx);
	await send(page, question, answer);
	const saved = await pool.get(key)!.client.getState();
	let previous = key;
	for (const destination of [cwd, other]) {
		const banner = await stopSetup(page);
		expect(await banner.getByRole("button").allTextContents()).toEqual([
			"Resume session",
			"Choose directory…",
			"Return to Automate",
			"dismiss",
		]);
		let resume = banner.getByRole("button", { name: "Resume session", exact: true });
		if (destination === other) {
			await banner.getByRole("button", { name: "Choose directory…" }).click();
			const dialog = page.getByRole("dialog", { name: "choose runtime directory" });
			await dialog.getByLabel("runtime project path").fill(other);
			resume = dialog.getByRole("button", { name: "resume session", exact: true });
		}
		const [response] = await Promise.all([
			page.waitForResponse(`${base}/api/automations/setup/${previous}/resume`),
			resume.click(),
		]);
		expect(response.request().method()).toBe("POST");
		if (destination === other) expect(response.request().postDataJSON()).toEqual({ cwd: other });
		expect(response.ok(), await response.text()).toBe(true);
		const reopened = (await response.json()) as RuntimeInfoDto;
		expect(reopened).toMatchObject({
			cwd: destination,
			state: { sessionId: saved.sessionId, sessionFile: saved.sessionFile },
		});
		await page.waitForURL(`${base}/#/automate/setup/${reopened.key}`);
		await page.getByText(answer, { exact: true }).waitFor();
		if (destination === cwd) await send(page, followUp, recall);
		else await page.getByText(recall, { exact: true }).waitFor();
		await page.getByRole("link", { name: "← automate" }).click();
		const chat = button(live(page), "open");
		await chat.waitFor();
		const fleet = await page.request.get(`${base}/api/fleet/live`);
		expect(await fleet.json()).toMatchObject({ runtimes: [] });
		await chat.click();
		await page.waitForURL(`${base}/#/automate/setup/${reopened.key}`);
		previous = reopened.key;
	}
}, 60_000);

it("reopens an unlaunched setup from a project row after a dashboard restart and saves empty setups", async (ctx) => {
	const { page, base, key, cwd, pool, restart } = await setup(ctx);
	await send(page, question, answer);
	const { sessionId, sessionFile } = await pool.get(key)!.client.getState();
	expect(sessionFile).toBeDefined();
	await button(await stopSetup(page), "Return to Automate").click();
	const row = past(page).getByRole("row").filter({ hasText: question });
	await button(row, "resume").waitFor();
	expect(await inventory(page, base)).toMatchObject({
		runs: [],
		setups: [],
		diskSetups: [{ id: sessionId, path: sessionFile, cwd, firstMessage: question }],
	});

	// Leave Automate, discard the browser document and start a new server/pool on the same home.
	await page.getByRole("link", { name: "fleet", exact: true }).click();
	await page.waitForURL(`${base}/#/`);
	const restarted = await restart();
	const [opened] = await Promise.all([createdRuntime(page, restarted), button(row, "resume").click()]);
	expect(opened.request().method()).toBe("POST");
	expect(opened.request().postDataJSON()).toEqual({ cwd, sessionPath: sessionFile });
	expect(opened.ok(), await opened.text()).toBe(true);
	const reopened = (await opened.json()) as RuntimeInfoDto;
	expect(reopened).toMatchObject({ cwd, state: { sessionId, sessionFile } });
	await page.waitForURL(`${restarted}/#/automate/setup/${reopened.key}`);
	await page.getByText(question, { exact: true }).waitFor();
	await page.getByText(answer, { exact: true }).waitFor();
	await send(page, followUp, recall);
	await button(await stopSetup(page), "Return to Automate").click();
	await button(row, "resume").waitFor();

	const project = past(page)
		.getByRole("rowgroup")
		.filter({ has: page.getByRole("row").filter({ hasText: question }) });
	await button(project, "+ new").click();
	const dialog = page.getByRole("dialog", { name: "new automation", exact: true });
	expect(await dialog.getByLabel("project path", { exact: true }).inputValue()).toBe(cwd);
	const empty = await startSetup(page, restarted, cwd);
	await button(await stopSetup(page), "Return to Automate").click();
	await expect
		.poll(async () => (await inventory(page, restarted)).diskSetups.map(({ id }) => id))
		.toContain(empty.state.sessionId);
	const saved = await inventory(page, restarted);
	expect(saved).toMatchObject({ runs: [], setups: [] });
	expect(saved.diskSetups).toHaveLength(2);
	expect(saved.diskSetups).toContainEqual(
		expect.objectContaining({ id: empty.state.sessionId, cwd, messageCount: 0 }),
	);
	const emptyRow = past(page)
		.getByRole("row")
		.filter({ has: button(page, "resume") })
		.filter({ hasNotText: question });
	await button(emptyRow, "resume").waitFor();
	const fleet: FleetDto = await (await page.request.get(`${restarted}/api/fleet`)).json();
	expect(fleet).toMatchObject({ runtimes: [], diskSessions: [] });
}, 90_000);
