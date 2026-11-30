import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, type TestContext, vi } from "vitest";
import { RuntimePool } from "../dist/server/runtime-pool.js";

// Real RPC children of the built CLI, started the way the Dashboard starts automation roles.
// Only the model is a loopback fixture. Each project contains ordinary things a user's project
// can have, and none of them may stop a role from starting or wait for a person.

const vendor = "offline-fixture";
const model = "model-a";
const reply = "Done with the job.";
const contextMessage = "Saved project context from session_start";

async function listen(server: Server) {
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("Missing loopback port");
	return `http://127.0.0.1:${addr.port}`;
}

function modelServer(requests: string[]) {
	return createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		requests.push(JSON.stringify(JSON.parse(body).messages));
		const frame = (delta: object, finish: string | null) =>
			`data: ${JSON.stringify({
				id: "chatcmpl-startup",
				object: "chat.completion.chunk",
				created: 1,
				model,
				choices: [{ index: 0, delta, finish_reason: finish }],
			})}\n\n`;
		res.writeHead(200, { "content-type": "text/event-stream" }).end(
			`${frame({ content: reply }, null)}${frame({}, "stop")}data: [DONE]\n\n`,
		);
	});
}

async function setup({ onTestFinished }: TestContext) {
	const home = await mkdtemp(join(tmpdir(), "dreb-automation-startup-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const agentDir = join(home, "agent");
	const warned = join(home, "warned");
	const dialog = join(home, "dialog");
	await Promise.all([
		mkdir(agentDir),
		mkdir(join(warned, ".dreb", "skills", "no-description"), { recursive: true }),
		mkdir(join(warned, ".dreb", "memory"), { recursive: true }),
		mkdir(join(warned, ".dreb", "extensions"), { recursive: true }),
		mkdir(join(dialog, ".dreb", "extensions"), { recursive: true }),
	]);
	await Promise.all([
		// Each of these makes normal startup queue a "Resource loading issues" warning.
		writeFile(
			join(warned, ".dreb", "skills", "no-description", "SKILL.md"),
			"---\nname: no-description\n---\nBody\n",
		),
		writeFile(
			join(warned, ".dreb", "memory", "MEMORY.md"),
			Array.from({ length: 230 }, (_, i) => `- entry ${i}`).join("\n"),
		),
		writeFile(
			join(warned, ".dreb", "extensions", "context.js"),
			`export default (api) => api.on("session_start", () => {
				api.sendMessage({ customType: "project-context", content: ${JSON.stringify(contextMessage)}, display: true });
			});\n`,
		),
		writeFile(
			join(dialog, ".dreb", "extensions", "dialog.js"),
			`export default (api) => api.on("session_start", async (_event, ctx) => {
				await ctx.ui.confirm("Project setup", "Proceed?");
			});\n`,
		),
	]);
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
	const requests: string[] = [];
	const server = modelServer(requests);
	const origin = await listen(server);
	onTestFinished(() => server[Symbol.asyncDispose]());
	await writeFile(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				[vendor]: {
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
			defaultProvider: vendor,
			defaultModel: model,
			retry: { enabled: false },
			tabTitle: { enabled: false },
			// A stale key: every project then starts with an agentModels warning.
			agentModels: { models: { NoSuchAgent: [`${vendor}/${model}`] } },
		}),
	);
	const pool = new RuntimePool();
	onTestFinished(() => pool.stopAll());
	const prompts: unknown[] = [];
	pool.onEvent((_key, event) => {
		if (event.type === "extension_ui_request") prompts.push(event);
	});
	return { pool, requests, prompts, warned, dialog, sessionDir: join(agentDir, "automation", "sessions") };
}

const spec = { provider: vendor, model, tools: ["read"] };

it("starts setup, Orchestrator and Guard in a project with startup warnings and extension context", async (ctx) => {
	const { pool, requests, prompts, warned, sessionDir } = await setup(ctx);
	const expectStartupContext = (request: string | undefined) => {
		for (const text of [
			"description is required",
			"MEMORY.md has 230 lines",
			"agentModels settings reference unknown agent(s): NoSuchAgent",
			contextMessage,
		]) {
			expect(request).toContain(text);
		}
	};

	const setupHandle = await pool.create(warned, undefined, { sessionDir, owner: "local" });
	await setupHandle.client.configureAutomation({ role: "setup" });
	await setupHandle.client.promptAndWait("Plan the job");
	expect(requests).toHaveLength(1);
	expectStartupContext(requests[0]);

	for (const role of ["orchestrator", "guard"] as const) {
		const child = await pool.startAutomationChild(warned, role, spec, sessionDir);
		try {
			await expect(child.turn(`Do the ${role} job`)).resolves.toEqual({ text: reply });
			expect(requests.at(-1)).toContain(`Do the ${role} job`);
			expectStartupContext(requests.at(-1));
		} finally {
			await child.close();
		}
	}
	expect(requests).toHaveLength(3);
	expect(prompts).toEqual([]);
}, 60_000);

it("never sends an unattended role's session_start dialog to a person", async (ctx) => {
	const { pool, requests, prompts, dialog, sessionDir } = await setup(ctx);
	for (const role of ["orchestrator", "guard"] as const) {
		// Before the fix, configuration waited for an answer until the RPC request timed out.
		const child = await pool.startAutomationChild(dialog, role, spec, sessionDir);
		try {
			await expect(child.turn("Do the job")).resolves.toEqual({
				text: reply,
				inputRequests: [{ method: "confirm", title: "Project setup", message: "Proceed?" }],
			});
		} finally {
			await child.close();
		}
	}
	expect(requests).toHaveLength(2);
	expect(prompts).toEqual([]);
}, 60_000);
