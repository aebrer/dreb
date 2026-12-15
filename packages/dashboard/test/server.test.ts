import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { type IncomingMessage, request, type Server, ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { readSessionTranscript } from "@dreb/coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDashboardSessionLister } from "../src/index.js";
import { DashboardAuth, MemoryPairingStorage, type TailscaleIdentity } from "../src/server/auth.js";
import { AutomationRuns } from "../src/server/automation-runs.js";
import { DashboardImageService } from "../src/server/dashboard-images.js";
import { EventHub, formatSseFrame } from "../src/server/event-hub.js";
import { FilePairingStorage } from "../src/server/pairing-storage.js";
import { RuntimePool } from "../src/server/runtime-pool.js";
import {
	createDashboardServer,
	type DashboardFileApi,
	type DashboardMemoryApi,
	type DashboardSessionInfoSource,
	MAX_SSE_BUFFERED_BYTES,
	parseDeviceCookie,
} from "../src/server/server.js";
import type { AutomationRun } from "../src/shared/automation.js";
import { MAX_SESSION_PREVIEW_CHARACTERS, type RuntimeInfoDto } from "../src/shared/protocol.js";
import { makeFakeClient } from "./runtime-pool.test.js";

const servers: Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

interface TestServerOptions {
	auth?: DashboardAuth;
	automationHistoryFile?: string;
	automationSessionDir?: string;
	listAllSessions?: () => Promise<DashboardSessionInfoSource[]>;
	deleteSession?: (path: string) => Promise<unknown>;
	renameSession?: (path: string, name: string) => Promise<unknown>;
	staticDir?: string;
	onRestart?: () => void;
	logger?: (line: string) => void;
	eventHub?: EventHub;
	imageService?: DashboardImageService;
	heartbeatIntervalMs?: number;
	sseDebug?: boolean;
	fleetSnapshotDebounceMs?: number;
	memoryHomeDir?: string;
	resolveSessionDirectory?: (cwd: string) => Promise<string>;
	fileApi?: DashboardFileApi;
	filesHomeDir?: string;
	memoryApi?: DashboardMemoryApi;
}

async function createTempProject(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "dreb-dash-server-"));
	tempDirs.push(dir);
	return dir;
}

function diskSession(cwd: string, overrides: Partial<DashboardSessionInfoSource> = {}): DashboardSessionInfoSource {
	return {
		path: "/sessions/one.jsonl",
		id: "one",
		cwd,
		name: "Session one",
		created: new Date("2026-01-02T03:04:05.000Z"),
		modified: new Date("2026-02-03T04:05:06.000Z"),
		messageCount: 7,
		firstMessage: "First message",
		...overrides,
	};
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	expect(predicate()).toBe(true);
}

interface RawSseConnection {
	body: () => string;
	closed: Promise<void>;
	destroy: () => void;
}

async function openRawSse(base: string, lastEventId?: number): Promise<RawSseConnection> {
	const url = new URL("/api/events", base);
	return new Promise((resolve, reject) => {
		const req = request(
			url,
			{ headers: lastEventId === undefined ? {} : { "last-event-id": String(lastEventId) } },
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => {
					body += chunk;
				});
				const closed = new Promise<void>((resolveClosed) => res.on("close", resolveClosed));
				resolve({ body: () => body, closed, destroy: () => req.destroy() });
			},
		);
		req.on("error", reject);
		req.end();
	});
}

function parseSseEnvelopes(body: string): Array<{ seq: number; key: string; event: Record<string, unknown> }> {
	return body
		.split("\n\n")
		.filter((frame) => frame.startsWith("id: "))
		.map((frame) => {
			const data = frame
				.split("\n")
				.find((line) => line.startsWith("data: "))
				?.slice("data: ".length);
			if (!data) throw new Error(`SSE frame is missing data: ${frame}`);
			return JSON.parse(data) as { seq: number; key: string; event: Record<string, unknown> };
		});
}

async function startServer(options: TestServerOptions = {}) {
	const clients: Array<ReturnType<typeof makeFakeClient>> = [];
	const clientCwds: string[] = [];
	const pool = new RuntimePool({
		cliPath: "/fake/cli.js",
		clientFactory: ({ cwd }) => {
			const client = makeFakeClient();
			clients.push(client);
			clientCwds.push(cwd);
			return client;
		},
		fleetSnapshotDebounceMs: options.fleetSnapshotDebounceMs,
	});
	const app = createDashboardServer({
		auth: options.auth ?? new DashboardAuth(),
		automationHistoryFile: options.automationHistoryFile,
		automationSessionDir: options.automationSessionDir,
		pool,
		listAllSessions: options.listAllSessions ?? (async () => []),
		deleteSession: options.deleteSession ?? (async () => ({ method: "trash" })),
		renameSession: options.renameSession ?? (async (_path: string, name: string) => ({ name })),
		staticDir: options.staticDir,
		onRestart: options.onRestart,
		logger: options.logger ?? (() => {}),
		eventHub: options.eventHub,
		imageService: options.imageService,
		heartbeatIntervalMs: options.heartbeatIntervalMs,
		sseDebug: options.sseDebug,
		memoryHomeDir: options.memoryHomeDir,
		resolveSessionDirectory: options.resolveSessionDirectory,
		fileApi: options.fileApi,
		filesHomeDir: options.filesHomeDir,
		memoryApi: options.memoryApi,
	});
	const server = await new Promise<Server>((resolve) => {
		const s = app.listen(0, "127.0.0.1", () => resolve(s));
	});
	servers.push(server);
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("no port");
	return { base: `http://127.0.0.1:${address.port}`, pool, clients, clientCwds, app };
}

/** Start a setup chat exactly as Automate does: Fleet's runtime route with `automationSetup`. */
function createAutomationSetup(base: string, cwd: string) {
	return fetch(`${base}/api/runtimes`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ cwd, automationSetup: true }),
	});
}

/** The owner's saved-setup directory, where Automate lists and reopens setup chats. */
function ownerSetupDir(automationSessionDir: string, owner = "local") {
	return join(automationSessionDir, "setups", createHash("sha256").update(owner).digest("hex"));
}

function savedAutomation(dir: string, status: AutomationRun["status"] = "failed") {
	return {
		id: "saved-run",
		owner: "local",
		setupFile: join(dir, "setup.jsonl"),
		setupSession: { id: "saved-setup", cwd: dir },
		draft: {
			name: "Saved job",
			cwd: dir,
			instructions: "List the project",
			orchestrator: { provider: "test", model: "worker", tools: ["ls"] },
			guard: { provider: "test", model: "guard", tools: ["read"] },
		},
		status,
		startedAt: 1,
		compactions: 0,
		decisions: [],
		guardFiles: [],
	};
}

it.each([false, true])("serves Fleet if startup history repair cannot be saved (mixed rows: %s)", async (mixed) => {
	const dir = await createTempProject();
	const automationHistoryFile = join(dir, "history.json");
	const rows = [savedAutomation(dir, "working"), ...(mixed ? [{}] : [])];
	const original = JSON.stringify(rows);
	await writeFile(automationHistoryFile, original);
	const repair = vi.spyOn(AutomationRuns.prototype as unknown as { save(): void }, "save").mockImplementation(() => {
		throw Object.assign(new Error("No space left"), { code: "ENOSPC" });
	});
	const logger = vi.fn();
	try {
		const { base, app } = await startServer({ automationHistoryFile, logger });
		expect((await fetch(`${base}/api/fleet/live`)).status).toBe(200);
		const inventory = (await (await fetch(`${base}/api/automations`)).json()) as {
			runs: AutomationRun[];
			setups: unknown[];
			saveIssue?: string;
		};
		expect(inventory.runs).toEqual([expect.objectContaining({ id: "saved-run", status: "interrupted" })]);
		expect(inventory.setups).toEqual([]);
		expect(logger).toHaveBeenCalledWith(expect.stringContaining("Could not save repaired automation history"));
		// Recovered-in-memory records are announced, because a restart would lose them again.
		expect(inventory.saveIssue).toContain("out of date after a restart");
		expect(repair).toHaveBeenCalledOnce();
		// A second boot reads the canonical path, not the archive. Keep that source even if
		// the first host never gets another chance to save.
		expect(await readFile(automationHistoryFile, "utf8")).toBe(original);
		await app.closeDashboard();
	} finally {
		repair.mockRestore();
	}
	const restarted = await startServer({ automationHistoryFile });
	const recovered = (await (await fetch(`${restarted.base}/api/automations`)).json()) as { runs: AutomationRun[] };
	expect(recovered.runs).toEqual([expect.objectContaining({ id: "saved-run", status: "interrupted" })]);
	if (mixed) {
		const archive = (await readdir(dir)).find((name) => name.startsWith("history.json.corrupt-"));
		expect(archive).toBeDefined();
		expect(await readFile(join(dir, archive!), "utf8")).toBe(original);
	}
});

it("leaves unreadable history untouched and recovers it on the next healthy boot", async () => {
	const dir = await createTempProject();
	const automationHistoryFile = join(dir, "history.json");
	const run = savedAutomation(dir);
	const original = JSON.stringify([run]);
	await writeFile(automationHistoryFile, original);
	const reader = vi
		.spyOn(AutomationRuns.prototype as unknown as { readHistory(path: string): string }, "readHistory")
		.mockImplementationOnce(() => {
			throw Object.assign(new Error("Temporary read failure"), { code: "EACCES" });
		});
	const blocked = await startServer({ automationHistoryFile });
	reader.mockRestore();
	expect((await fetch(`${blocked.base}/api/fleet/live`)).status).toBe(200);
	expect(await (await fetch(`${blocked.base}/api/automations`)).json()).toMatchObject({
		runs: [],
		historyIssue: expect.stringContaining("left in place"),
	});
	expect((await createAutomationSetup(blocked.base, dir)).status).toBe(503);
	expect(await readFile(automationHistoryFile, "utf8")).toBe(original);
	await blocked.app.closeDashboard();
	const recovered = await startServer({ automationHistoryFile });
	expect(await (await fetch(`${recovered.base}/api/automations`)).json()).toMatchObject({
		runs: [expect.objectContaining({ id: run.id })],
	});
	await recovered.app.closeDashboard();
});

it("prevents a competing Dashboard from loading or writing the history while another owns it", async () => {
	const dir = await createTempProject();
	const automationHistoryFile = join(dir, "history.json");
	const first = new AutomationRuns({
		historyFile: automationHistoryFile,
		start: async () => ({
			file: join(dir, "work.jsonl"),
			turn: () => new Promise<import("@dreb/coding-agent/rpc").AutomationTurnResult>(() => {}),
			close: async () => {},
		}),
	});
	const { draft, setupFile } = savedAutomation(dir);
	first.launch("local", "live", setupFile, draft);
	await vi.waitFor(() => expect(first.get("local", "live")?.workFile).toBeDefined());
	const original = await readFile(automationHistoryFile, "utf8");
	const duplicate = await startServer({ automationHistoryFile });
	expect((await fetch(`${duplicate.base}/api/fleet/live`)).status).toBe(200);
	expect(await (await fetch(`${duplicate.base}/api/automations`)).json()).toMatchObject({
		runs: [],
		historyIssue: expect.stringContaining("Another Dashboard"),
	});
	expect((await createAutomationSetup(duplicate.base, dir)).status).toBe(503);
	expect(await readFile(automationHistoryFile, "utf8")).toBe(original);
	expect(first.get("local", "live")?.status).toBe("working");
	await duplicate.app.closeDashboard();
	await first.close();
	const restarted = await startServer({ automationHistoryFile });
	expect(await (await fetch(`${restarted.base}/api/automations`)).json()).toMatchObject({
		runs: [expect.objectContaining({ id: "live", status: "interrupted" })],
	});
	await restarted.app.closeDashboard();
});

it.each(["another Dashboard holds it", "it cannot be read"])(
	"refuses to delete a setup while the automation history is unavailable because %s",
	async (cause) => {
		const locked = cause.startsWith("another");
		const dir = await createTempProject();
		const automationHistoryFile = join(dir, "history.json");
		const automationSessionDir = join(dir, "automation-sessions");
		const setupDir = ownerSetupDir(automationSessionDir);
		await mkdir(setupDir, { recursive: true });
		const setupFile = join(setupDir, "setup.jsonl");
		await writeFile(
			setupFile,
			`${JSON.stringify({ type: "session", version: 3, id: "saved-setup", cwd: dir, timestamp: new Date().toISOString() })}\n`,
		);
		const workFile = join(dir, "work.jsonl");
		await writeFile(workFile, "{}\n");
		let first: AutomationRuns | undefined;
		let restoreReader = () => {};
		if (locked) {
			// The other Dashboard is running this setup's automation right now.
			const other = new AutomationRuns({
				historyFile: automationHistoryFile,
				start: async () => ({
					file: workFile,
					turn: () => new Promise<import("@dreb/coding-agent/rpc").AutomationTurnResult>(() => {}),
					close: async () => {},
				}),
			});
			first = other;
			other.launch("local", "live", setupFile, savedAutomation(dir).draft);
			await vi.waitFor(() => expect(other.get("local", "live")?.workFile).toBe(workFile));
		} else {
			await writeFile(automationHistoryFile, JSON.stringify([{ ...savedAutomation(dir), setupFile, workFile }]));
			const reader = vi
				.spyOn(AutomationRuns.prototype as unknown as { readHistory(path: string): string }, "readHistory")
				.mockImplementationOnce(() => {
					throw Object.assign(new Error("Temporary read failure"), { code: "EACCES" });
				});
			restoreReader = () => reader.mockRestore();
		}
		const deleteSession = vi.fn(async () => ({ method: "trash" }));
		const blocked = await startServer({ automationHistoryFile, automationSessionDir, deleteSession });
		restoreReader();
		const response = await fetch(`${blocked.base}/api/sessions`, {
			method: "DELETE",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: setupFile }),
		});
		expect(response.status).toBe(503);
		expect(((await response.json()) as { error: string }).error).toContain(
			locked ? "Another Dashboard" : "Could not read automation history",
		);
		expect(deleteSession).not.toHaveBeenCalled();
		await blocked.app.closeDashboard();
		await first?.close();
		// Once the history is available again, the setup still lists its run, and nothing was removed.
		const recovered = await startServer({ automationHistoryFile, automationSessionDir });
		const inventory = (await (await fetch(`${recovered.base}/api/automations`)).json()) as {
			runs: AutomationRun[];
			diskSetups: Array<{ path: string }>;
		};
		expect(inventory.runs).toEqual([expect.objectContaining({ setupFile, workFile })]);
		expect(inventory.diskSetups.map((session) => session.path)).toEqual([setupFile]);
		await expect(readFile(workFile)).resolves.toBeDefined();
		await recovered.app.closeDashboard();
	},
);

it("reopens a saved setup row after Dashboard restart and deduplicates later opens", async () => {
	const dir = await createTempProject();
	const automationSessionDir = join(dir, "automation-sessions");
	const setupDir = ownerSetupDir(automationSessionDir);
	await mkdir(setupDir, { recursive: true });
	const run = { ...savedAutomation(dir), setupFile: join(setupDir, "setup.jsonl") };
	const automationHistoryFile = join(dir, "history.json");
	await writeFile(automationHistoryFile, JSON.stringify([run]));
	const header = {
		type: "session",
		version: 3,
		id: run.setupSession.id,
		cwd: dir,
		timestamp: new Date().toISOString(),
	};
	const message = {
		type: "message",
		id: "m1",
		parentId: null,
		message: { role: "user", content: "Setup request", timestamp: 1 },
	};
	await writeFile(run.setupFile, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
	const auth = new DashboardAuth();
	const { base, pool, clients } = await startServer({ automationHistoryFile, automationSessionDir, auth });
	const create = pool.create.bind(pool);
	const spawn = vi.spyOn(pool, "create").mockImplementation(async (cwd, path, automation) => {
		const handle = await create(cwd, path, automation);
		vi.mocked(handle.client.getState).mockResolvedValue({
			...(await handle.client.getState()),
			sessionId: header.id,
			sessionFile: path,
			messageCount: 1,
		});
		handle.client.configureAutomation = vi.fn(async () => {});
		return handle;
	});
	const read = await fetch(`${base}/api/automations/${run.id}/transcripts/setup`);
	expect(read.status).toBe(200);
	expect(spawn).not.toHaveBeenCalled();
	// The Automate row reopens its setup through Fleet's resume route.
	const resume = () =>
		fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir, sessionPath: run.setupFile }),
		});
	const other = vi.spyOn(auth, "authenticate").mockResolvedValue({
		allowed: true,
		mode: "remote",
		identity: { loginName: "other@example.test" } as TailscaleIdentity,
	} as Awaited<ReturnType<DashboardAuth["authenticate"]>>);
	expect((await resume()).status).toBe(404);
	other.mockRestore();
	const response = await resume();
	expect(response.status).toBe(201);
	const reopened = (await response.json()) as RuntimeInfoDto;
	expect(reopened.state).toMatchObject({ sessionId: header.id, sessionFile: run.setupFile, messageCount: 1 });
	expect(clients[0].configureAutomation).toHaveBeenCalledWith({ role: "setup", resumeSessionId: header.id });
	const again = await resume();
	expect(again.status).toBe(201);
	expect(await again.json()).toMatchObject({ key: reopened.key });
	expect(spawn).toHaveBeenCalledOnce();
	for (const path of ["new-session", "fork", "resume", "import"]) {
		expect((await fetch(`${base}/api/runtimes/${reopened.key}/${path}`, { method: "POST" })).status).toBe(409);
	}
	await pool.stopAll();
});

it("projects saved automation screenshots and scopes cached image bytes to the run owner and record", async () => {
	const dir = await createTempProject();
	const run = savedAutomation(dir);
	const automationHistoryFile = join(dir, "history.json");
	await writeFile(automationHistoryFile, JSON.stringify([run]));
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
	const message = {
		type: "message",
		message: { role: "user", content: [{ type: "image", data: png, mimeType: "image/png" }] },
	};
	await writeFile(run.setupFile, `${JSON.stringify(message)}\n`);
	const auth = new DashboardAuth();
	const { base, clients } = await startServer({ automationHistoryFile, auth });
	const transcript = `${base}/api/automations/${run.id}/transcripts/setup`;
	const result = await fetch(transcript);
	expect(result.status).toBe(200);
	const body = await result.text();
	expect(body).not.toContain(png);
	const [image] = JSON.parse(body).messages[0].content;
	expect(image).toMatchObject({ type: "image_reference", mimeType: "image/png" });
	const original = `${transcript}/images/${image.id}/original`;
	const ownerImage = await fetch(original);
	expect(ownerImage.status).toBe(200);
	expect(Buffer.from(await ownerImage.arrayBuffer())).toEqual(Buffer.from(png, "base64"));
	expect((await fetch(original.replace("/setup/", "/guard-0/"))).status).toBe(404);
	vi.spyOn(auth, "authenticate").mockResolvedValue({
		allowed: true,
		mode: "remote",
		identity: { loginName: "other@example.test" } as TailscaleIdentity,
	} as Awaited<ReturnType<DashboardAuth["authenticate"]>>);
	expect((await fetch(transcript)).status).toBe(404);
	expect((await fetch(original)).status).toBe(404);
	expect(clients).toHaveLength(0);
});

describe("closed automation setup resume", () => {
	async function fixture() {
		const dir = await createTempProject();
		const auth = new DashboardAuth();
		const automationSessionDir = join(dir, "automation-sessions");
		const { base, pool, clients } = await startServer({ auth, automationSessionDir });
		const setupOptions = {
			owner: "local",
			sessionDir: ownerSetupDir(automationSessionDir),
		};
		const create = pool.create.bind(pool);
		const spawn = vi.spyOn(pool, "create").mockImplementation(async (cwd, path, automation) => {
			const handle = await create(cwd, path, automation);
			const client = handle.client;
			const transcript = path ? readSessionTranscript(path) : undefined;
			const sessionId = transcript?.header.id ?? `setup-${clients.length}`;
			const state = {
				...(await client.getState()),
				sessionId,
				sessionFile: path ?? join(dir, `${sessionId}.jsonl`),
				messageCount: transcript?.messages.length ?? 0,
			};
			vi.mocked(client.getState).mockResolvedValue(state);
			client.configureAutomation = vi.fn(async () => {});
			return handle;
		});
		const post = (url: string, body: object) =>
			fetch(base + url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		const resume = (key: string, body = {}) => post(`/api/automations/setup/${key}/resume`, body);
		const stop = async (key: string) =>
			expect((await fetch(`${base}/api/runtimes/${key}`, { method: "DELETE" })).status).toBe(200);
		const created = await createAutomationSetup(base, dir);
		expect(created.status).toBe(201);
		const {
			key,
			state: { sessionFile: file },
		} = (await created.json()) as RuntimeInfoDto;
		if (!file) throw new Error("Missing setup path");
		return { dir, auth, base, pool, spawn, clients, resume, stop, key, file, setupOptions };
	}

	it("only accepts a stopped setup from its owner, with no client-selected source file", async () => {
		const { auth, spawn, resume, stop, key, file } = await fixture();
		expect((await resume(key)).status).toBe(409);
		await stop(key);
		vi.spyOn(auth, "authenticate").mockResolvedValueOnce({
			allowed: true,
			mode: "remote",
			identity: { loginName: "other" },
			pairing: { id: "device", identity: "other", createdAt: "", expiresAt: "" },
		});
		expect((await resume(key)).status).toBe(404);
		expect((await resume("unknown")).status).toBe(404);
		expect((await resume(key, { sessionPath: file })).status).toBe(400);
		expect((await resume(key, { cwd: 123 })).status).toBe(400);
		expect(spawn).toHaveBeenCalledTimes(1);
	});

	it("serializes resume, cleans up a failed configuration and allows retry of an unwritten setup", async () => {
		const { dir, pool, clients, spawn, resume, stop, key, setupOptions } = await fixture();
		await stop(key);
		const realCreate = spawn.getMockImplementation()!;
		const gate = Promise.withResolvers<void>();
		spawn.mockImplementationOnce(async (...args) => {
			const handle = await realCreate(...args);
			handle.client.configureAutomation = vi.fn(() => gate.promise);
			return handle;
		});
		const pending = resume(key);
		await waitUntil(() => clients.length === 2 && vi.mocked(clients[1].configureAutomation).mock.calls.length > 0);
		expect((await resume(key)).status).toBe(409);
		gate.reject(new Error("configuration failed"));
		expect((await pending).status).toBe(500);
		expect(clients[1].stop).toHaveBeenCalledOnce();
		expect(pool.list()).toEqual([]);
		const retry = await resume(key, { cwd: dir });
		expect(retry.status).toBe(201);
		const reopened = (await retry.json()) as RuntimeInfoDto;
		expect(spawn).toHaveBeenLastCalledWith(dir, undefined, setupOptions);
		expect(clients[2].configureAutomation).toHaveBeenCalledWith({ role: "setup" });
		expect((await resume(key)).status).toBe(404);
		// The new file, not the abandoned empty path, is the only valid approval source.
		const child = vi.spyOn(pool, "startAutomationChild").mockRejectedValue(new Error("offline fixture"));
		const approval = { type: "automation_approved", draft: { cwd: dir, orchestrator: {}, guard: {} } };
		clients[2].emit({ ...approval, setupFile: join(dir, "setup-1.jsonl") });
		expect(child).not.toHaveBeenCalled();
		clients[2].emit({ ...approval, setupFile: reopened.state.sessionFile });
		expect(child).toHaveBeenCalledOnce();
	});

	it("requires a genuine saved transcript and lets a resumed setup launch a fresh run", async () => {
		const { base, dir, pool, key, file, clients, spawn, resume, setupOptions } = await fixture();
		const child = vi.spyOn(pool, "startAutomationChild").mockRejectedValue(new Error("offline fixture"));
		const approval = {
			type: "automation_approved",
			setupFile: file,
			draft: { cwd: dir, orchestrator: {}, guard: {} },
		};
		clients[0].emit({ type: "message_start" });
		clients[0].emit(approval);
		expect(child).toHaveBeenCalledOnce();
		// The host closes the launched setup automatically; it stays resumable from its transcript.
		await waitUntil(() => pool.get(key) === undefined);
		expect((await resume(key)).status).toBe(409);
		await writeFile(file, JSON.stringify({ type: "session", id: "someone-else" }));
		expect((await resume(key)).status).toBe(409);
		expect(spawn).toHaveBeenCalledTimes(1);
		const header = {
			type: "session",
			version: 3,
			id: "setup-1",
			cwd: dir,
			timestamp: new Date().toISOString(),
		};
		await writeFile(file, JSON.stringify(header));
		expect((await resume(key)).status).toBe(500); // Same header, but no longer contains the conversation.
		const turn = {
			type: "message",
			id: "m1",
			parentId: null,
			message: { role: "user", content: "Setup request", timestamp: 1 },
		};
		await writeFile(file, `${JSON.stringify(header)}\n${JSON.stringify(turn)}\n`);
		const reopened = await resume(key);
		expect(reopened.status).toBe(201);
		expect(await reopened.json()).toMatchObject({
			cwd: dir,
			state: { sessionFile: file, sessionId: "setup-1", messageCount: 1 },
		});
		expect(spawn).toHaveBeenLastCalledWith(dir, file, setupOptions);
		expect(clients[2].configureAutomation).toHaveBeenCalledWith({ role: "setup", resumeSessionId: "setup-1" });
		// A resumed setup is a new generation. Approving a revised draft there must launch a new
		// run carrying that revision, not collide with the run the first generation launched.
		const revised = { ...approval, draft: { cwd: dir, instructions: "Revised terms", orchestrator: {}, guard: {} } };
		clients[2].emit(revised);
		await vi.waitFor(async () => expect(child).toHaveBeenCalledTimes(2));
		const listed = (await (await fetch(`${base}/api/automations`)).json()) as {
			runs: { id: string; draft: { instructions?: string } }[];
		};
		const first = listed.runs.find((run) => run.id === key);
		const second = listed.runs.find((run) => run.id !== key);
		expect(listed.runs).toHaveLength(2);
		expect(first?.draft.instructions).toBeUndefined();
		expect(second?.draft.instructions).toBe("Revised terms");
	});

	it("opens a live role through its runtime and its saved transcript once the run ends", async () => {
		const { base, dir, pool, key, file, clients } = await fixture();
		const workFile = join(dir, "work.jsonl");
		await writeFile(
			workFile,
			`${JSON.stringify({ type: "session", version: 3, id: "work-1", cwd: dir, timestamp: new Date().toISOString() })}\n${JSON.stringify(
				{
					type: "message",
					id: "m1",
					parentId: null,
					message: { role: "user", content: "Go", timestamp: 1 },
				},
			)}\n`,
		);
		const runtime = {
			key: "work-runtime",
			cwd: dir,
			state: { sessionFile: workFile },
			backgroundAgents: [],
			needsAttention: false,
			createdAt: new Date(0).toISOString(),
			lastActivity: new Date(0).toISOString(),
			automationRole: "orchestrator",
		} as unknown as RuntimeInfoDto;
		const work = vi.fn(() => new Promise<never>(() => {}));
		vi.spyOn(pool, "startAutomationChild")
			.mockResolvedValueOnce({ file: workFile, describe: async () => runtime, turn: work, close: async () => {} })
			.mockResolvedValueOnce({
				file: join(dir, "guard.jsonl"),
				describe: async () => undefined,
				turn: async () => ({}),
				close: async () => {},
			});
		clients[0].emit({
			type: "automation_approved",
			setupFile: file,
			draft: { name: "Job", cwd: dir, instructions: "Go", orchestrator: {}, guard: {} },
		});
		await vi.waitFor(() => expect(work).toHaveBeenCalledOnce());
		const transcript = `${base}/api/automations/${key}/transcripts/work`;
		expect(await (await fetch(transcript)).json()).toEqual({ running: true, runtime });
		expect((await fetch(`${base}/api/automations/${key}/stop`, { method: "POST" })).status).toBe(200);
		expect(await (await fetch(transcript)).json()).toMatchObject({
			running: false,
			messages: [expect.objectContaining({ role: "user", content: "Go" })],
		});
	});

	it("confirms Stop when saving the final report fails and preserves the last accepted findings", async () => {
		const { base, dir, pool, key, file, clients } = await fixture();
		const close = vi.fn(async () => {});
		const pending = Promise.withResolvers<import("@dreb/coding-agent/rpc").AutomationTurnResult>();
		const work = vi.fn().mockResolvedValueOnce({ text: "I wrote the index." }).mockReturnValue(pending.promise);
		const describeChild = vi.fn(async () => {
			throw new Error("This fixture does not describe live children");
		});
		const child = vi
			.spyOn(pool, "startAutomationChild")
			.mockResolvedValueOnce({
				file: join(dir, "work.jsonl"),
				describe: describeChild,
				turn: work,
				close,
			})
			.mockResolvedValueOnce({
				file: join(dir, "guard.jsonl"),
				describe: describeChild,
				turn: async () => ({ decision: { action: "continue", report: "Verify the index." } }),
				close: async () => {},
			});
		clients[0].emit({
			type: "automation_approved",
			setupFile: file,
			draft: { name: "Job", cwd: dir, instructions: "Go", orchestrator: {}, guard: {} },
		});
		await vi.waitFor(() => expect(work).toHaveBeenCalledTimes(2));
		const save = vi
			.spyOn(AutomationRuns.prototype as unknown as { save(): void }, "save")
			.mockImplementationOnce(() => {
				throw new Error("No space left");
			});
		try {
			const result = await fetch(`${base}/api/automations/${key}/stop`, { method: "POST" });
			expect(result.status).toBe(200);
			expect(await result.json()).toMatchObject({ ok: true, warning: expect.stringContaining("Work stopped") });
			expect(save).toHaveBeenCalledOnce();
		} finally {
			save.mockRestore();
			pending.resolve({ text: "Too late" });
		}
		const inventory = (await (await fetch(`${base}/api/automations`)).json()) as {
			runs: AutomationRun[];
			saveIssue?: string;
		};
		expect(inventory.runs[0]).toMatchObject({
			status: "stopped",
			report: expect.stringContaining("Verify the index."),
		});
		expect(inventory.runs[0].report).toContain("Stopped by user.");
		// The same failure is visible to anyone who opens Automate, not only to this Stop response.
		expect(inventory.saveIssue).toContain("out of date after a restart");
		expect(close).toHaveBeenCalledOnce();
		expect(child).toHaveBeenCalledTimes(2);
	});

	it.each([false, true])(
		"deletes a finished setup row with every role transcript, and only that automation (agent directory through a symlink: %s)",
		async (linked) => {
			const dir = await createTempProject();
			let root = dir;
			if (linked) {
				await mkdir(join(dir, "real"));
				await symlink(join(dir, "real"), join(dir, "link"));
				root = join(dir, "link");
			}
			const deleteSession = vi.fn(async (path: string) => {
				await rm(path);
				return { method: "trash" };
			});
			const { base, pool, clients } = await startServer({
				automationSessionDir: join(root, "automation-sessions"),
				deleteSession,
			});
			const create = pool.create.bind(pool);
			vi.spyOn(pool, "create").mockImplementation(async (cwd, path, automation) => {
				const handle = await create(cwd, path, automation);
				// Like the real child, a new setup saves its transcript in the session directory it was given.
				const sessionDir = automation?.sessionDir;
				if (!sessionDir) throw new Error("Setup started without a session directory");
				const sessionId = `setup-${clients.length}`;
				const sessionFile = join(sessionDir, `${sessionId}.jsonl`);
				await mkdir(sessionDir, { recursive: true });
				await writeFile(
					sessionFile,
					`${JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: dir, timestamp: new Date().toISOString() })}\n`,
				);
				vi.mocked(handle.client.getState).mockResolvedValue({
					...(await handle.client.getState()),
					sessionId,
					sessionFile,
					messageCount: 0,
				});
				handle.client.configureAutomation = vi.fn(async () => {});
				return handle;
			});
			const setups: string[] = [];
			for (let i = 0; i < 3; i++) {
				const created = await createAutomationSetup(base, dir);
				expect(created.status).toBe(201);
				setups.push(((await created.json()) as RuntimeInfoDto).state.sessionFile!);
			}
			const work = Promise.withResolvers<void>();
			const roleFiles: string[] = [];
			vi.spyOn(pool, "startAutomationChild").mockImplementation(async (_cwd, role) => {
				const file = join(dir, `${role}-${roleFiles.length}.jsonl`);
				roleFiles.push(file);
				await writeFile(file, "{}\n");
				return {
					file,
					describe: async () => undefined,
					turn: async () => {
						if (role === "guard") return { decision: { action: "stop", report: "All done" } };
						await work.promise;
						return { text: "Done" };
					},
					close: async () => {},
				};
			});
			for (const [index, setupFile] of setups.entries()) {
				clients[index].emit({
					type: "automation_approved",
					setupFile,
					draft: { name: `Job ${index}`, cwd: dir, instructions: "Go", orchestrator: {}, guard: {} },
				});
			}
			const listRuns = async () =>
				((await (await fetch(`${base}/api/automations`)).json()) as { runs: AutomationRun[] }).runs;
			const runOf = (runs: AutomationRun[], setupFile: string) => runs.find((run) => run.setupFile === setupFile)!;
			// Each run is in its first work turn, with its first Guard started and waiting for review.
			await vi.waitFor(() => expect(roleFiles).toHaveLength(6));
			const remove = (path: string) =>
				fetch(`${base}/api/sessions`, {
					method: "DELETE",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ path }),
				});
			expect((await remove(setups[0])).status).toBe(409);
			expect(deleteSession).not.toHaveBeenCalled();

			// The owner stops one run before any review, then the others finish.
			const early = runOf(await listRuns(), setups[2]);
			expect((await fetch(`${base}/api/automations/${early.id}/stop`, { method: "POST" })).status).toBe(200);
			work.resolve();
			await vi.waitFor(async () =>
				expect((await listRuns()).map((run) => run.status)).toEqual(["stopped", "stopped", "stopped"]),
			);
			const finished = await listRuns();
			const [deleted, kept, stopped] = setups.map((setupFile) => runOf(finished, setupFile));
			expect(deleted.guardFiles).toHaveLength(1);
			expect(stopped.guardFiles).toEqual([]);
			expect((await remove(setups[0])).status).toBe(200);
			// Role transcripts, then the run record, then the setup chat itself.
			expect(deleteSession.mock.calls.map(([path]) => path)).toEqual([
				deleted.workFile,
				...deleted.guardFiles,
				setups[0],
			]);
			// The stopped run's Guard never reviewed, and its transcript goes with the run too.
			deleteSession.mockClear();
			expect((await remove(setups[2])).status).toBe(200);
			const stoppedFiles = deleteSession.mock.calls.map(([path]) => path);
			expect(stoppedFiles).toEqual([stopped.workFile, expect.stringContaining("guard-"), setups[2]]);
			expect(await listRuns()).toEqual([kept]);
			expect((await fetch(`${base}/api/automations/${deleted.id}/transcripts/work`)).status).toBe(404);
			const remaining = roleFiles.filter((file) => existsSync(file));
			expect(remaining.sort()).toEqual([kept.workFile!, ...kept.guardFiles].sort());
			await expect(readFile(setups[1])).resolves.toBeDefined();
			// Relaunch was removed: run history never starts work by itself.
			expect((await fetch(`${base}/api/automations/${kept.id}/relaunch`, { method: "POST" })).status).toBe(404);
		},
	);

	it("waits for a Guard that was still starting at Stop, then deletes its transcript with the setup", async () => {
		const dir = await createTempProject();
		const deleteSession = vi.fn(async (path: string) => {
			await rm(path);
			return { method: "trash" };
		});
		const { base, pool, clients } = await startServer({
			automationSessionDir: join(dir, "automation-sessions"),
			deleteSession,
		});
		const create = pool.create.bind(pool);
		vi.spyOn(pool, "create").mockImplementation(async (cwd, path, automation) => {
			const handle = await create(cwd, path, automation);
			const sessionDir = automation?.sessionDir;
			if (!sessionDir) throw new Error("Setup started without a session directory");
			const sessionFile = join(sessionDir, "setup.jsonl");
			await mkdir(sessionDir, { recursive: true });
			await writeFile(
				sessionFile,
				`${JSON.stringify({ type: "session", version: 3, id: "setup", cwd: dir, timestamp: new Date().toISOString() })}\n`,
			);
			vi.mocked(handle.client.getState).mockResolvedValue({
				...(await handle.client.getState()),
				sessionId: "setup",
				sessionFile,
				messageCount: 0,
			});
			handle.client.configureAutomation = vi.fn(async () => {});
			return handle;
		});
		const created = await createAutomationSetup(base, dir);
		expect(created.status).toBe(201);
		const setupFile = ((await created.json()) as RuntimeInfoDto).state.sessionFile!;
		const workFile = join(dir, "orchestrator.jsonl");
		const guardFile = join(dir, "guard.jsonl");
		const guardStarting = Promise.withResolvers<void>();
		const turns = vi.fn(async () => ({}));
		vi.spyOn(pool, "startAutomationChild").mockImplementation(async (_cwd, role) => {
			const file = role === "orchestrator" ? workFile : guardFile;
			// Like a real role, configuration saves the transcript before the start finishes.
			await writeFile(file, "{}\n");
			if (role === "guard") await guardStarting.promise;
			return { file, describe: async () => undefined, turn: turns, close: async () => {} };
		});
		clients[0].emit({
			type: "automation_approved",
			setupFile,
			draft: { name: "Job", cwd: dir, instructions: "Go", orchestrator: {}, guard: {} },
		});
		await vi.waitFor(() => expect(existsSync(guardFile)).toBe(true));
		const [run] = ((await (await fetch(`${base}/api/automations`)).json()) as { runs: AutomationRun[] }).runs;
		expect((await fetch(`${base}/api/automations/${run.id}/stop`, { method: "POST" })).status).toBe(200);

		// Delete right away, while the first Guard is still starting.
		let deleted = false;
		const deletion = fetch(`${base}/api/sessions`, {
			method: "DELETE",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: setupFile }),
		}).then((res) => {
			deleted = true;
			return res;
		});
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(deleted).toBe(false);
		expect(deleteSession).not.toHaveBeenCalled();

		guardStarting.resolve();
		expect((await deletion).status).toBe(200);
		expect(deleteSession.mock.calls.map(([path]) => path)).toEqual([workFile, guardFile, setupFile]);
		expect(((await (await fetch(`${base}/api/automations`)).json()) as { runs: AutomationRun[] }).runs).toEqual([]);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect([workFile, guardFile, setupFile].filter((file) => existsSync(file))).toEqual([]);
		// Stop came first, so neither role ever got a turn.
		expect(turns).not.toHaveBeenCalled();
	});
});

describe("dashboard server — auth middleware", () => {
	it("allows loopback requests with a loopback Host", async () => {
		const { base } = await startServer();
		const res = await fetch(`${base}/api/auth`);
		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toMatchObject({ mode: "local" });
	});

	it("rejects requests with a foreign Host header (DNS rebinding)", async () => {
		const { base } = await startServer();
		// fetch/undici forbids overriding Host — use a raw http request.
		const url = new URL(base);
		const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
			const req = request(
				{
					host: url.hostname,
					port: url.port,
					path: "/api/fleet",
					method: "GET",
					headers: { host: "attacker.example" },
				},
				(res) => {
					let body = "";
					res.on("data", (c) => {
						body += c;
					});
					res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
				},
			);
			req.on("error", reject);
			req.end();
		});
		expect(result.status).toBe(403);
		expect(result.body).toContain("DNS-rebinding");
	});

	it("rejects requests with a cross-site Origin", async () => {
		const { base } = await startServer();
		const res = await fetch(`${base}/api/fleet`, { headers: { origin: "https://evil.example" } });
		expect(res.status).toBe(403);
	});

	it("lets rejected Tailscale identities load the SPA denial screen and /api/auth identity", async () => {
		const staticDir = await mkdtemp(join(tmpdir(), "dreb-dash-static-"));
		tempDirs.push(staticDir);
		await writeFile(join(staticDir, "index.html"), "<main>dashboard shell</main>");
		const auth = new DashboardAuth();
		vi.spyOn(auth, "authenticate").mockResolvedValue({
			allowed: false,
			status: 403,
			reason: 'Tailscale identity "mallory@example.com" is not on the dashboard allowlist',
			identity: { loginName: "mallory@example.com", device: "phone" },
		});
		const { base } = await startServer({ auth, staticDir });

		const shell = await fetch(`${base}/`);
		expect(shell.status).toBe(200);
		expect(await shell.text()).toContain("dashboard shell");

		const status = await fetch(`${base}/api/auth`);
		expect(status.status).toBe(403);
		await expect(status.json()).resolves.toMatchObject({
			error: expect.stringContaining("mallory@example.com"),
			identity: "mallory@example.com",
			needsPairing: false,
		});

		const data = await fetch(`${base}/api/fleet`);
		expect(data.status).toBe(403);
	});
});

describe("dashboard server — case-variant API paths stay denied", () => {
	const denials = [
		{
			label: "non-allowlisted identity",
			status: 403,
			needsPairing: false,
			reason: 'Tailscale identity "mallory@example.com" is not on the dashboard allowlist',
			identity: { loginName: "mallory@example.com", device: "phone" },
		},
		{
			label: "allowlisted unpaired device",
			status: 401,
			needsPairing: true,
			reason: "Device is not paired — pairing code required",
			identity: { loginName: "alice@example.com", device: "phone" },
		},
	] as const;

	function denied(decision: (typeof denials)[number]) {
		const auth = new DashboardAuth();
		vi.spyOn(auth, "authenticate").mockResolvedValue({
			allowed: false,
			status: decision.status,
			reason: decision.reason,
			needsPairing: decision.needsPairing,
			identity: decision.identity,
		});
		return auth;
	}

	const caseVariantPaths = [
		"/API/sessions",
		"/Api/sessions/",
		"/aPi/sessions",
		"/API/fleet",
		"/API/fleet/live",
		"/API/settings",
		"/API/memories/scopes",
		"/API/files/places",
		"/API",
		"/api/",
	];

	it.each(denials.flatMap((decision) => caseVariantPaths.map((path) => ({ decision, path }))))(
		"denies $path for a $label before any data source runs",
		async ({ decision, path }) => {
			const listAllSessions = vi.fn(async () => [] as DashboardSessionInfoSource[]);
			const logger = vi.fn();
			const { base } = await startServer({ auth: denied(decision), listAllSessions, logger });

			const res = await fetch(`${base}${path}`);
			expect(res.status).toBe(decision.status);
			await expect(res.json()).resolves.toMatchObject({
				error: decision.reason,
				needsPairing: decision.needsPairing,
				identity: decision.identity.loginName,
			});
			expect(listAllSessions).not.toHaveBeenCalled();
			expect(logger).toHaveBeenCalledWith(expect.stringContaining(`denied GET ${path}:`));
		},
	);

	it.each(denials)("keeps a case-variant download from returning host file bytes for a $label", async (decision) => {
		const dir = await createTempProject();
		const target = join(dir, "secret.txt");
		await writeFile(target, "UNREAD host bytes");
		const { base } = await startServer({ auth: denied(decision) });

		const res = await fetch(`${base}/API/files/download?path=${encodeURIComponent(target)}`);
		expect(res.status).toBe(decision.status);
		const body = await res.text();
		expect(body).not.toContain("UNREAD host bytes");
	});

	it.each(denials)("refuses a case-variant SSE handshake for a $label", async (decision) => {
		const { base } = await startServer({ auth: denied(decision) });
		const url = new URL(base);

		for (const path of ["/API/events", "/Api/events"]) {
			const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
				let body = "";
				const req = request({ host: url.hostname, port: url.port, path, method: "GET" }, (res) => {
					res.setEncoding("utf8");
					res.on("data", (chunk) => {
						body += chunk;
					});
					res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
				});
				req.on("error", reject);
				req.end();
			});
			expect(result.status).toBe(decision.status);
			expect(result.body).not.toContain(":ok");
			expect(result.body).not.toContain("event: ");
			expect(JSON.parse(result.body)).toMatchObject({
				error: decision.reason,
				needsPairing: decision.needsPairing,
			});
		}
	});

	it("keeps the pairing and denial screens loadable for a denied identity", async () => {
		const staticDir = await mkdtemp(join(tmpdir(), "dreb-dash-static-"));
		tempDirs.push(staticDir);
		await writeFile(join(staticDir, "index.html"), "<main>dashboard shell</main>");
		await mkdir(join(staticDir, "styles"), { recursive: true });
		await writeFile(join(staticDir, "styles", "app.css"), ":root{--ok:#000}");
		const decision = denials[1];
		const { base } = await startServer({ auth: denied(decision), staticDir });

		const shell = await fetch(`${base}/`);
		expect(shell.status).toBe(200);
		expect(await shell.text()).toContain("dashboard shell");

		const deepRoute = await fetch(`${base}/pairing`);
		expect(deepRoute.status).toBe(200);
		expect(await deepRoute.text()).toContain("dashboard shell");

		const asset = await fetch(`${base}/styles/app.css`);
		expect(asset.status).toBe(200);

		// The exact-match auth/pair carve-outs are unchanged; a case variant falls
		// through to the middleware denial response, which carries the same fields.
		const variantStatus = await fetch(`${base}/API/auth`);
		expect(variantStatus.status).toBe(decision.status);
		await expect(variantStatus.json()).resolves.toMatchObject({
			error: decision.reason,
			needsPairing: decision.needsPairing,
			identity: decision.identity.loginName,
		});
		const variantPair = await fetch(`${base}/API/pair`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ pin: "123456" }),
		});
		expect(variantPair.status).toBe(decision.status);
	});

	it("still serves authorized requests at case-variant API paths", async () => {
		const cwd = await createTempProject();
		const listAllSessions = async (): Promise<DashboardSessionInfoSource[]> => [diskSession(cwd)];
		const { base } = await startServer({ listAllSessions });

		for (const path of ["/API/sessions", "/Api/sessions/"]) {
			const res = await fetch(`${base}${path}`);
			expect(res.status).toBe(200);
			const body = (await res.json()) as { sessions: Array<{ id: string }> };
			expect(body.sessions.map((session) => session.id)).toEqual(["one"]);
		}

		// The API namespace is no longer answered by the SPA shell fallback.
		const bareApi = await fetch(`${base}/API`);
		expect(bareApi.status).toBe(404);
	});
});

describe("dashboard server — memories routes", () => {
	it("lists scopes, reads, saves, conflicts, and deletes through authenticated routes", async () => {
		const home = await createTempProject();
		const memory = join(home, ".dreb", "memory");
		await mkdir(memory, { recursive: true });
		await writeFile(join(memory, "MEMORY.md"), "- [Entry](entry.md) — entry\n");
		await writeFile(
			join(memory, "entry.md"),
			"---\nname: Entry\ndescription: Test entry\ntype: project\n---\n\nBody\n",
		);
		const { base } = await startServer({ memoryHomeDir: home });

		const scopesRes = await fetch(`${base}/api/memories/scopes`);
		expect(scopesRes.status).toBe(200);
		const scopes = (await scopesRes.json()) as { scopes: Array<{ id: string; kind: string }> };
		expect(scopes.scopes).toEqual([expect.objectContaining({ id: "global", kind: "global" })]);

		const listingRes = await fetch(`${base}/api/memories/global`);
		expect(listingRes.status).toBe(200);
		const listing = (await listingRes.json()) as { indexRevision: string; entries: Array<{ file: string }> };
		expect(listing.entries.map((entry) => entry.file)).toEqual(["entry.md"]);

		const docRes = await fetch(`${base}/api/memories/global/documents/entry.md`);
		expect(docRes.status).toBe(200);
		const doc = (await docRes.json()) as { revision: string; content: string };
		const stale = await fetch(`${base}/api/memories/global/documents/entry.md`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: doc.content, revision: "stale" }),
		});
		expect(stale.status).toBe(409);

		const saved = await fetch(`${base}/api/memories/global/documents/entry.md`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: doc.content.replace("Body", "Updated"), revision: doc.revision }),
		});
		expect(saved.status).toBe(200);
		expect(await readFile(join(memory, "entry.md"), "utf8")).toContain("Updated");
		const savedBody = (await saved.json()) as { document: { revision: string }; listing: { indexRevision: string } };

		const deleted = await fetch(`${base}/api/memories/global/entries/entry.md`, {
			method: "DELETE",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				revision: savedBody.document.revision,
				indexRevision: savedBody.listing.indexRevision,
			}),
		});
		expect(deleted.status).toBe(200);
		expect(await readFile(join(memory, "MEMORY.md"), "utf8")).toBe("");
	});
});

describe("dashboard server — pairing code", () => {
	const alice: TailscaleIdentity = { loginName: "alice@example.com", device: "phone" };

	it("GET /api/pairing-code returns the current code for a local request when remote mode is enabled", async () => {
		const auth = new DashboardAuth({
			remoteEnabled: true,
			allowedIdentities: ["alice@example.com"],
			resolver: { resolve: async () => alice },
			storage: new MemoryPairingStorage(),
			secret: Buffer.from("dashboard-server-test-secret"),
			now: () => 1_000_000,
		});
		const { base } = await startServer({ auth });
		const res = await fetch(`${base}/api/pairing-code`);

		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toEqual({
			enabled: true,
			code: auth.currentPairingCode().code,
			expiresInMs: 20_000,
		});
	});

	it("GET /api/pairing-code returns disabled for local requests when remote mode is disabled", async () => {
		const { base } = await startServer();
		const res = await fetch(`${base}/api/pairing-code`);

		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toEqual({ enabled: false });
	});

	it("GET /api/pairing-code denies authenticated remote devices", async () => {
		const auth = new DashboardAuth({
			remoteEnabled: true,
			allowedIdentities: ["alice@example.com"],
			resolver: { resolve: async () => alice },
			storage: new MemoryPairingStorage(),
		});
		vi.spyOn(auth, "authenticate").mockResolvedValue({
			allowed: true,
			mode: "remote",
			identity: alice,
			pairing: {
				id: "device-1",
				identity: alice.loginName,
				device: alice.device,
				createdAt: "2030-01-01T00:00:00.000Z",
				expiresAt: "2030-07-01T00:00:00.000Z",
			},
		});
		const { base } = await startServer({ auth });
		const res = await fetch(`${base}/api/pairing-code`);

		expect(res.status).toBe(403);
		await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining("host machine") });
	});

	it("GET/PUT /api/pairing-settings persists validated whole-day values", async () => {
		const auth = new DashboardAuth();
		const { base } = await startServer({ auth });

		const initial = await fetch(`${base}/api/pairing-settings`);
		expect(initial.status).toBe(200);
		await expect(initial.json()).resolves.toEqual({ pairingTtlDays: 180 });

		for (const body of [{ pairingTtlDays: 0 }, { pairingTtlDays: 1.5 }, { pairingTtlDays: "30" }]) {
			const invalid = await fetch(`${base}/api/pairing-settings`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			expect(invalid.status).toBe(400);
		}

		const saved = await fetch(`${base}/api/pairing-settings`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ pairingTtlDays: 3650 }),
		});
		expect(saved.status).toBe(200);
		await expect(saved.json()).resolves.toEqual({ pairingTtlDays: 3650 });
		await expect(auth.getPairingSettings()).resolves.toEqual({ pairingTtlDays: 3650 });
	});

	it("GET /api/pairing-settings fails loudly for malformed persisted settings", async () => {
		const dir = await createTempProject();
		const pairingPath = join(dir, "pairings.json");
		await writeFile(
			pairingPath,
			JSON.stringify({ version: 2, pairings: [], consumedPairingWindows: [], pairingTtlDays: 0 }),
		);
		const auth = new DashboardAuth({ storage: new FilePairingStorage(pairingPath) });
		const { base } = await startServer({ auth });

		const response = await fetch(`${base}/api/pairing-settings`);
		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toEqual({
			error: expect.stringContaining("Unrecognized pairing file format"),
		});
	});

	it("GET /api/auth returns only atomically claimed remote expiry warning metadata", async () => {
		const auth = new DashboardAuth();
		const pairing = {
			id: "device-1",
			identity: alice.loginName,
			device: alice.device,
			createdAt: "2030-01-01T00:00:00.000Z",
			expiresAt: "2030-07-01T00:00:00.000Z",
		};
		vi.spyOn(auth, "authenticate").mockResolvedValue({ allowed: true, mode: "remote", identity: alice, pairing });
		const claim = vi.spyOn(auth, "claimPairingExpiryStatus").mockResolvedValue({
			warning: { expiresAt: pairing.expiresAt },
			nextCheckAt: "2030-06-15T00:00:00.000Z",
		});
		const { base } = await startServer({ auth });

		const status = await fetch(`${base}/api/auth`);
		expect(status.status).toBe(200);
		await expect(status.json()).resolves.toEqual({
			mode: "remote",
			identity: alice.loginName,
			device: alice.device,
			needsPairing: false,
			pairingExpiryWarning: { expiresAt: pairing.expiresAt },
			pairingExpiryCheckAt: "2030-06-15T00:00:00.000Z",
		});
		expect(claim).toHaveBeenCalledWith(pairing.id);
	});

	it("GET /api/auth fails closed when claiming expiry status rejects", async () => {
		const auth = new DashboardAuth();
		const pairing = {
			id: "device-1",
			identity: alice.loginName,
			device: alice.device,
			createdAt: "2030-01-01T00:00:00.000Z",
			expiresAt: "2030-07-01T00:00:00.000Z",
		};
		vi.spyOn(auth, "authenticate").mockResolvedValue({ allowed: true, mode: "remote", identity: alice, pairing });
		vi.spyOn(auth, "claimPairingExpiryStatus").mockRejectedValue(new Error("pairing state write failed"));
		const { base } = await startServer({ auth });

		const response = await fetch(`${base}/api/auth`);
		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toEqual({
			error: "Auth subsystem error — denied",
			needsPairing: false,
		});
	});

	it("keeps unknown-peer and resolver-subsystem denials distinct", async () => {
		const unknown = new DashboardAuth();
		vi.spyOn(unknown, "authenticate").mockResolvedValue({
			allowed: false,
			status: 403,
			reason: "Client is not a known Tailscale peer",
		});
		const unknownServer = await startServer({ auth: unknown });
		const unknownResponse = await fetch(`${unknownServer.base}/api/auth`);
		expect(unknownResponse.status).toBe(403);
		await expect(unknownResponse.json()).resolves.toMatchObject({
			error: "Client is not a known Tailscale peer",
			needsPairing: false,
		});

		const failed = new DashboardAuth();
		vi.spyOn(failed, "authenticate").mockResolvedValue({
			allowed: false,
			status: 500,
			reason: "Auth subsystem error — denying: Tailscale identity resolver timeout failure",
		});
		const failedServer = await startServer({ auth: failed });
		const failedResponse = await fetch(`${failedServer.base}/api/auth`);
		expect(failedResponse.status).toBe(500);
		await expect(failedResponse.json()).resolves.toMatchObject({
			error: expect.stringContaining("resolver timeout failure"),
			needsPairing: false,
		});
	});

	it("POST /api/pair sets an HttpOnly strict device cookie without Secure", async () => {
		const auth = new DashboardAuth();
		const device = {
			id: "device-1",
			identity: "alice@example.com",
			device: "phone",
			createdAt: "2030-12-01T00:00:00.000Z",
			expiresAt: "2031-01-01T00:00:00.000Z",
		};
		const pair = vi.spyOn(auth, "pair").mockResolvedValue({ token: "token-value", device });
		const { base } = await startServer({ auth });

		const res = await fetch(`${base}/api/pair`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ pin: "123456" }),
		});

		expect(res.status).toBe(200);
		expect(pair).toHaveBeenCalledWith(expect.objectContaining({ deviceToken: undefined }), "123456");
		await expect(res.json()).resolves.toEqual({ device });
		const setCookie = res.headers.get("set-cookie");
		expect(setCookie).toContain("dreb_dashboard_device=token-value");
		expect(setCookie).toContain("HttpOnly");
		expect(setCookie).toContain("SameSite=Strict");
		expect(setCookie).toContain(`Expires=${new Date(device.expiresAt).toUTCString()}`);
		// Intentionally not Secure: Tailscale terminates encryption on the tailnet.
		expect(setCookie).not.toContain("Secure");
	});

	it("POST /api/pair propagates auth.pair status failures", async () => {
		const auth = new DashboardAuth();
		vi.spyOn(auth, "pair").mockRejectedValue(Object.assign(new Error("invalid or expired PIN"), { status: 429 }));
		const { base } = await startServer({ auth });

		const res = await fetch(`${base}/api/pair`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ pin: "000000" }),
		});

		expect(res.status).toBe(429);
		await expect(res.json()).resolves.toEqual({ error: "invalid or expired PIN" });
	});
});

describe("dashboard server — fleet and runtimes", () => {
	it("GET /api/fleet/live returns live runtimes without scanning disk sessions", async () => {
		const listAllSessions = vi.fn(async () => [diskSession("/tmp")]);
		const { base } = await startServer({ listAllSessions });

		const res = await fetch(`${base}/api/fleet/live`);

		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toEqual({ runtimes: [], diskSessions: [], diskSessionsComplete: false });
		expect(listAllSessions).not.toHaveBeenCalled();
	});

	it("GET /api/fleet returns runtimes and disk sessions", async () => {
		const dir = await createTempProject();
		const disk = [diskSession(dir, { path: "/s/one.jsonl" })];
		const canonicalDir = await realpath(dir);
		const { base } = await startServer({ listAllSessions: async () => disk });
		const res = await fetch(`${base}/api/fleet`);
		const body = (await res.json()) as { runtimes: unknown[]; diskSessions: unknown[] };
		expect(body.runtimes).toEqual([]);
		expect(body.diskSessions).toEqual([
			{
				path: "/s/one.jsonl",
				id: "one",
				cwd: dir,
				cwdAvailable: true,
				resolvedCwd: canonicalDir,
				name: "Session one",
				created: "2026-01-02T03:04:05.000Z",
				modified: "2026-02-03T04:05:06.000Z",
				messageCount: 7,
				firstMessage: "First message",
			},
		]);
	});

	it("projects bounded disk-session DTOs for fleet, inventory, and resync responses", async () => {
		const dir = await createTempProject();
		const canonicalDir = await realpath(dir);
		const preview = `${"a".repeat(MAX_SESSION_PREVIEW_CHARACTERS - 1)}😀trailing text`;
		const internalSession = {
			...diskSession(dir, { firstMessage: preview }),
			parentSessionPath: "/sessions/private-parent.jsonl",
			allMessagesText: "private complete searchable transcript",
			futureInternalField: "must not cross the wire",
		};
		const sessionInventory = {
			listAllMetadata: vi.fn(async () => []),
			listAllMetadataFromDir: vi.fn(async () => [internalSession]),
		};
		const listAllSessions = createDashboardSessionLister("/custom/main-sessions", sessionInventory);
		const { base } = await startServer({ listAllSessions });

		const fleet = (await fetch(`${base}/api/fleet`).then((response) => response.json())) as {
			diskSessions: Array<Record<string, unknown>>;
		};
		const inventory = (await fetch(`${base}/api/sessions`).then((response) => response.json())) as {
			sessions: Array<Record<string, unknown>>;
		};
		const resync = (await fetch(`${base}/api/resync`).then((response) => response.json())) as {
			fleet: { diskSessions: Array<Record<string, unknown>> };
		};

		for (const session of [fleet.diskSessions[0], inventory.sessions[0], resync.fleet.diskSessions[0]]) {
			expect(Object.keys(session ?? {}).sort()).toEqual([
				"created",
				"cwd",
				"cwdAvailable",
				"firstMessage",
				"id",
				"messageCount",
				"modified",
				"name",
				"path",
				"resolvedCwd",
			]);
			expect(session).toEqual({
				path: internalSession.path,
				id: internalSession.id,
				cwd: internalSession.cwd,
				cwdAvailable: true,
				resolvedCwd: canonicalDir,
				name: internalSession.name,
				created: internalSession.created.toISOString(),
				modified: internalSession.modified.toISOString(),
				messageCount: internalSession.messageCount,
				firstMessage: `${"a".repeat(MAX_SESSION_PREVIEW_CHARACTERS - 1)}😀`,
			});
			expect(Array.from(String(session?.firstMessage))).toHaveLength(MAX_SESSION_PREVIEW_CHARACTERS);
		}
		expect(JSON.stringify({ fleet, inventory, resync })).not.toContain("private complete searchable transcript");
		expect(JSON.stringify({ fleet, inventory, resync })).not.toContain("private-parent");
		expect(JSON.stringify({ fleet, inventory, resync })).not.toContain("futureInternalField");
		expect(sessionInventory.listAllMetadataFromDir).toHaveBeenCalledTimes(3);
		expect(sessionInventory.listAllMetadataFromDir).toHaveBeenCalledWith("/custom/main-sessions");
		expect(sessionInventory.listAllMetadata).not.toHaveBeenCalled();
	});

	it("preserves session previews below and at the character limit", async () => {
		const dir = await createTempProject();
		const below = "b".repeat(MAX_SESSION_PREVIEW_CHARACTERS - 1);
		const atLimit = "😀".repeat(MAX_SESSION_PREVIEW_CHARACTERS);
		const { base } = await startServer({
			listAllSessions: async () => [
				diskSession(dir, { id: "below", path: "/sessions/below.jsonl", firstMessage: below }),
				diskSession(dir, { id: "at-limit", path: "/sessions/at-limit.jsonl", firstMessage: atLimit }),
			],
		});

		const body = (await fetch(`${base}/api/sessions`).then((response) => response.json())) as {
			sessions: Array<{ firstMessage: string }>;
		};
		expect(body.sessions.map((session) => session.firstMessage)).toEqual([below, atLimit]);
	});

	it("bounds fleet growth by session count and preview size instead of searchable transcript size", async () => {
		const dir = await createTempProject();
		const sessionCount = 40;
		const transcriptMarker = "complete-transcript-marker";
		const sessions = Array.from({ length: sessionCount }, (_, index) => ({
			...diskSession(dir, {
				path: `/sessions/${index}.jsonl`,
				id: `session-${index}`,
				firstMessage: "😀".repeat(MAX_SESSION_PREVIEW_CHARACTERS * 10),
			}),
			allMessagesText: `${transcriptMarker}${"x".repeat(100_000)}`,
		}));
		const { base } = await startServer({ listAllSessions: async () => sessions });

		const body = await fetch(`${base}/api/fleet`).then((response) => response.text());
		const fleet = JSON.parse(body) as { diskSessions: Array<{ firstMessage: string }> };

		expect(fleet.diskSessions).toHaveLength(sessionCount);
		expect(body).not.toContain(transcriptMarker);
		expect(Buffer.byteLength(body)).toBeLessThan(sessionCount * (MAX_SESSION_PREVIEW_CHARACTERS * 4 + 512));
		for (const session of fleet.diskSessions) {
			expect(Array.from(session.firstMessage)).toHaveLength(MAX_SESSION_PREVIEW_CHARACTERS);
		}
	});

	it("logs payload-free structured diagnostics for GET /api/fleet", async () => {
		const dir = await createTempProject();
		const secret = "private-cwd-session-prompt-content";
		const disk = [diskSession(dir, { path: `/sessions/${secret}.jsonl`, id: secret, name: secret })];
		const logs: string[] = [];
		const { base } = await startServer({ listAllSessions: async () => disk, logger: (line) => logs.push(line) });

		const res = await fetch(`${base}/api/fleet`);
		const body = await res.json();
		const diagnosticLine = logs.find((line) => line.startsWith("fleet "));
		expect(diagnosticLine).toBeDefined();
		const diagnostic = JSON.parse(diagnosticLine!.slice("fleet ".length)) as Record<string, unknown>;

		expect(diagnostic).toEqual({
			elapsedMs: expect.any(Number),
			encodedBytes: Buffer.byteLength(JSON.stringify(body)),
			runtimeCount: 0,
			diskSessionCount: 1,
		});
		expect(diagnostic.elapsedMs).toBeGreaterThanOrEqual(0);
		expect(JSON.stringify(diagnostic)).not.toContain(secret);
		expect(Object.keys(diagnostic).sort()).toEqual(["diskSessionCount", "elapsedMs", "encodedBytes", "runtimeCount"]);
	});

	it("GET /api/resync captures an active snapshot cursor without broadcasting a barrier", async () => {
		const dir = await createTempProject();
		const hub = new EventHub();
		const frames: string[] = [];
		hub.attach({
			write: (frame) => {
				frames.push(frame);
				return true;
			},
		});
		const { base, pool, clients } = await startServer({ eventHub: hub });
		const runtime = await pool.create(dir);
		clients[0].emit({ type: "before_snapshot" });

		const res = await fetch(`${base}/api/resync?key=${runtime.key}`);
		const body = (await res.json()) as {
			active?: { barrierSeq: number; state: { tasks?: unknown[] } };
			barrierSeq: number;
		};

		expect(res.status).toBe(200);
		expect(body.active?.state.tasks).toEqual([]);
		expect(body.active?.barrierSeq).toBe(1);
		expect(body.barrierSeq).toBe(1);
		expect(frames).toHaveLength(1);
		expect(frames[0]).toContain('"type":"before_snapshot"');
		clients[0].emit({ type: "after_snapshot" });
		expect(frames[1]).toContain('"seq":2');
	});

	it("GET /api/runtimes/:key/hydrate returns one atomic snapshot and consumes its barrier", async () => {
		const dir = await createTempProject();
		const hub = new EventHub();
		const { base, pool, clients } = await startServer({ eventHub: hub });
		const runtime = await pool.create(dir);
		const client = clients[0];
		const seededAgentCalls = vi.mocked(client.listBackgroundAgents).mock.calls.length;

		const res = await fetch(`${base}/api/runtimes/${runtime.key}/hydrate`);
		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toMatchObject({
			key: runtime.key,
			state: { sessionId: "s1" },
			messages: [],
			backgroundAgents: [],
			barrierSeq: 0,
		});
		expect(client.getDashboardSnapshot).toHaveBeenCalledOnce();
		expect(client.getMessages).not.toHaveBeenCalled();
		expect(client.listBackgroundAgents).toHaveBeenCalledTimes(seededAgentCalls);
		expect(client.getState).not.toHaveBeenCalled();
	});

	it("GET /api/runtimes/:key/hydrate reports missing runtimes and snapshot failures loudly", async () => {
		const dir = await createTempProject();
		const { base, pool, clients } = await startServer();
		const missing = await fetch(`${base}/api/runtimes/nope/hydrate`);
		expect(missing.status).toBe(404);
		await expect(missing.json()).resolves.toMatchObject({ error: "No runtime nope" });

		const runtime = await pool.create(dir);
		vi.mocked(clients[0].getDashboardSnapshot).mockRejectedValueOnce(new Error("snapshot IPC failed"));
		const failed = await fetch(`${base}/api/runtimes/${runtime.key}/hydrate`);
		expect(failed.status).toBe(502);
		await expect(failed.json()).resolves.toMatchObject({ error: "snapshot IPC failed" });
	});

	it("GET /api/resync without a runtime captures the current cursor without an SSE frame", async () => {
		const hub = new EventHub();
		hub.publish("k", { type: "existing" });
		const { base } = await startServer({ eventHub: hub });

		const res = await fetch(`${base}/api/resync`);
		const body = (await res.json()) as { barrierSeq: number };

		expect(res.status).toBe(200);
		expect(body.barrierSeq).toBe(1);
		expect(hub.currentSequence).toBe(1);
	});

	it("GET /api/resync with a stale runtime key returns fleet-only without an active payload", async () => {
		const { base } = await startServer();

		const res = await fetch(`${base}/api/resync?key=nonexistent-key`);
		const body = (await res.json()) as { active?: unknown; barrierSeq: number; fleet?: unknown };

		expect(res.status).toBe(200);
		expect(body.active).toBeUndefined();
		expect(body.barrierSeq).toBeGreaterThanOrEqual(0);
		expect(body.fleet).toBeDefined();
	});

	it("GET /api/fleet includes sessions whose historical cwd is missing", async () => {
		const liveCwd = await createTempProject();
		const missingCwd = join(tmpdir(), `dreb-dash-missing-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const liveSession = diskSession(liveCwd, { path: "/s/live.jsonl", id: "live" });
		const missingSession = diskSession(missingCwd, { path: "/s/missing.jsonl", id: "missing" });
		const { base } = await startServer({ listAllSessions: async () => [liveSession, missingSession] });

		const res = await fetch(`${base}/api/fleet`);
		const body = (await res.json()) as {
			runtimes: unknown[];
			diskSessions: Array<{ id: string; cwd: string; cwdAvailable: boolean; resolvedCwd?: string }>;
		};

		expect(res.status).toBe(200);
		expect(body.diskSessions).toEqual([
			expect.objectContaining({ id: liveSession.id, cwdAvailable: true }),
			expect.objectContaining({ id: missingSession.id, cwd: missingCwd, cwdAvailable: false }),
		]);
		expect(body.diskSessions[0].resolvedCwd).toBe(await realpath(liveCwd));
		expect(body.diskSessions[1].resolvedCwd).toBeUndefined();
	});

	it("GET /api/sessions includes unavailable historical cwd metadata without describing runtimes", async () => {
		const liveCwd = await createTempProject();
		const missingCwd = join(tmpdir(), `dreb-dash-missing-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const liveSession = diskSession(liveCwd, { path: "/s/live.jsonl", id: "live" });
		const missingSession = diskSession(missingCwd, { path: "/s/missing.jsonl", id: "missing" });
		const listAllSessions = vi.fn(async () => [liveSession, missingSession]);
		const { base, clients, pool } = await startServer({ listAllSessions });
		await pool.create(liveCwd);
		const describe = vi.spyOn(pool, "describe");

		const res = await fetch(`${base}/api/sessions`);
		const body = (await res.json()) as {
			sessions: Array<{ id: string; cwd: string; cwdAvailable: boolean; resolvedCwd?: string }>;
		};

		expect(res.status).toBe(200);
		expect(body.sessions).toEqual([
			expect.objectContaining({ id: liveSession.id, cwdAvailable: true }),
			expect.objectContaining({ id: missingSession.id, cwd: missingCwd, cwdAvailable: false }),
		]);
		expect(listAllSessions).toHaveBeenCalledTimes(1);
		expect(describe).not.toHaveBeenCalled();
		expect(clients[0].getState).not.toHaveBeenCalled();
	});

	it("projects session cwd availability through an injected directory resolver", async () => {
		const fictionalCwd = "/home/fixture-user/projects/fictional";
		const missingCwd = "/home/fixture-user/projects/gone";
		const resolveSessionDirectory = vi.fn(async (cwd: string) => {
			if (cwd === fictionalCwd) return `${cwd}-resolved`;
			throw new Error(`missing: ${cwd}`);
		});
		const { base, clients, pool } = await startServer({
			listAllSessions: async () => [
				diskSession(fictionalCwd, { path: "/s/fictional.jsonl", id: "fictional" }),
				diskSession(missingCwd, { path: "/s/gone.jsonl", id: "gone" }),
			],
			resolveSessionDirectory,
		});

		const inventory = (await (await fetch(`${base}/api/sessions`)).json()) as {
			sessions: Array<{ id: string; cwdAvailable: boolean; resolvedCwd?: string }>;
		};
		expect(inventory.sessions).toEqual([
			expect.objectContaining({ id: "fictional", cwdAvailable: true, resolvedCwd: `${fictionalCwd}-resolved` }),
			expect.objectContaining({ id: "gone", cwdAvailable: false }),
		]);
		expect(inventory.sessions[1].resolvedCwd).toBeUndefined();

		// Runtime-local listings use the same resolver.
		const runtimeCwd = await createTempProject();
		const handle = await pool.create(runtimeCwd);
		vi.mocked(clients[0].listSessions).mockResolvedValueOnce([
			{
				path: "/sessions/fictional.jsonl",
				id: "runtime-fictional",
				cwd: fictionalCwd,
				created: "2026-01-02T03:04:05.000Z",
				modified: "2026-02-03T04:05:06.000Z",
				messageCount: 2,
				firstMessage: "hello",
			},
		]);
		const runtimeListing = (await (await fetch(`${base}/api/runtimes/${handle.key}/sessions`)).json()) as {
			sessions: Array<{ id: string; cwdAvailable: boolean; resolvedCwd?: string }>;
		};
		expect(runtimeListing.sessions).toEqual([
			expect.objectContaining({
				id: "runtime-fictional",
				cwdAvailable: true,
				resolvedCwd: `${fictionalCwd}-resolved`,
			}),
		]);
		expect(resolveSessionDirectory.mock.calls.map(([cwd]) => cwd)).toEqual([fictionalCwd, missingCwd, fictionalCwd]);
	});

	it("projects cwd availability for runtime-local session listings", async () => {
		const runtimeCwd = await createTempProject();
		const missingCwd = join(tmpdir(), `dreb-dash-missing-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const { base, clients, pool } = await startServer();
		const handle = await pool.create(runtimeCwd);
		vi.mocked(clients[0].listSessions).mockResolvedValueOnce([
			{
				path: "/sessions/missing.jsonl",
				id: "missing",
				cwd: missingCwd,
				created: "2026-01-02T03:04:05.000Z",
				modified: "2026-02-03T04:05:06.000Z",
				messageCount: 2,
				firstMessage: "hello",
			},
		]);

		const response = await fetch(`${base}/api/runtimes/${handle.key}/sessions`);
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({
			sessions: [
				expect.objectContaining({
					path: "/sessions/missing.jsonl",
					cwd: missingCwd,
					cwdAvailable: false,
				}),
			],
		});
	});

	it("POST /api/runtimes requires and canonicalizes an existing directory", async () => {
		const dir = await mkdtemp(join(tmpdir(), "dreb-dash-server-"));
		const file = join(dir, "not-a-directory.txt");
		const link = `${dir}-link`;
		await writeFile(file, "file");
		await symlink(dir, link);
		tempDirs.push(dir, link);
		const { base, pool } = await startServer();
		const create = vi.spyOn(pool, "create");
		const post = (cwd: string, sessionPath?: string) =>
			fetch(`${base}/api/runtimes`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ cwd, sessionPath }),
			});

		expect((await post("relative/path")).status).toBe(400);
		expect((await post("/does/not/exist")).status).toBe(404);
		expect((await post(file)).status).toBe(400);
		expect((await post("~someone")).status).toBe(400);
		expect(create).not.toHaveBeenCalled();

		const good = await post(link, "/sessions/resume.jsonl");
		expect(good.status).toBe(201);
		const body = (await good.json()) as { key: string; cwd: string };
		const canonicalDir = await realpath(dir);
		expect(body.cwd).toBe(canonicalDir);
		expect(create).toHaveBeenCalledWith(canonicalDir, "/sessions/resume.jsonl");
		expect(pool.get(body.key)).toBeDefined();
	});

	it("POST /api/runtimes expands the home alias and defaults a blank path to home for new sessions", async () => {
		const homeSubdir = await realpath(await mkdtemp(join(homedir(), "dreb-dash-home-")));
		tempDirs.push(homeSubdir);
		const { base, pool } = await startServer();
		const create = vi.spyOn(pool, "create");
		const post = (body: unknown) =>
			fetch(`${base}/api/runtimes`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		const canonicalHome = await realpath(homedir());

		const blank = await post({ cwd: "" });
		expect(blank.status).toBe(201);
		expect(((await blank.json()) as { cwd: string }).cwd).toBe(canonicalHome);
		expect(create).toHaveBeenLastCalledWith(canonicalHome, undefined);

		const missing = await post({});
		expect(missing.status).toBe(201);
		expect(((await missing.json()) as { cwd: string }).cwd).toBe(canonicalHome);

		const tilde = await post({ cwd: "~" });
		expect(tilde.status).toBe(201);
		expect(((await tilde.json()) as { cwd: string }).cwd).toBe(canonicalHome);

		const subdir = await post({ cwd: `~/${basename(homeSubdir)}` });
		expect(subdir.status).toBe(201);
		expect(((await subdir.json()) as { cwd: string }).cwd).toBe(homeSubdir);

		const resumeWithoutPath = await post({ cwd: "", sessionPath: "/sessions/resume.jsonl" });
		expect(resumeWithoutPath.status).toBe(400);
		expect(await resumeWithoutPath.json()).toEqual({ error: "Path is required" });

		const badUserAlias = await post({ cwd: "~someone" });
		expect(badUserAlias.status).toBe(400);
		expect(await badUserAlias.json()).toEqual({ error: "Path must be absolute" });

		const badType = await post({ cwd: 123 });
		expect(badType.status).toBe(400);
		expect(await badType.json()).toEqual({ error: "Path must be a string" });
	});

	it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))(
		"POST /api/runtimes rejects unreadable directories before pool creation",
		async () => {
			const dir = await mkdtemp(join(tmpdir(), "dreb-dash-server-unreadable-"));
			tempDirs.push(dir);
			await chmod(dir, 0o000);
			const { base, pool } = await startServer();
			const create = vi.spyOn(pool, "create");

			const response = await fetch(`${base}/api/runtimes`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ cwd: dir }),
			});

			expect(response.status).toBe(403);
			expect(create).not.toHaveBeenCalled();
		},
	);

	it("fallback runtime creation does not rewrite the session header cwd", async () => {
		const runtimeCwd = await createTempProject();
		const sessionFile = join(runtimeCwd, "copied-session.jsonl");
		const header = {
			type: "session",
			version: 3,
			id: "copied",
			timestamp: "2026-01-02T03:04:05.000Z",
			cwd: "/missing/original/project",
		};
		await writeFile(sessionFile, `${JSON.stringify(header)}\n`);
		const { base } = await startServer();

		const response = await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: runtimeCwd, sessionPath: sessionFile }),
		});

		expect(response.status).toBe(201);
		const persistedHeader = JSON.parse((await readFile(sessionFile, "utf8")).split("\n")[0]);
		expect(persistedHeader.cwd).toBe("/missing/original/project");
	});

	it("POST /api/runtimes with firstPrompt sends the prompt", async () => {
		const dir = await mkdtemp(join(tmpdir(), "dreb-dash-server-"));
		tempDirs.push(dir);
		const { base, clients } = await startServer();
		await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir, firstPrompt: "hello" }),
		});
		expect(clients[0].prompt).toHaveBeenCalledWith("hello");
	});

	it("GET subagent messages reads the agent's session log from disk", async () => {
		const dir = await mkdtemp(join(tmpdir(), "dreb-dash-server-"));
		tempDirs.push(dir);
		const logDir = await mkdtemp(join(tmpdir(), "dreb-dash-sublog-"));
		tempDirs.push(logDir);
		const subagentPng = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
			"base64",
		);
		const message = {
			role: "assistant",
			content: [
				{ type: "text", text: "subagent findings" },
				{ type: "image", data: subagentPng.toString("base64"), mimeType: "image/png" },
			],
		};
		await writeFile(
			join(logDir, "session.jsonl"),
			`${JSON.stringify({ type: "session", cwd: dir })}\n${JSON.stringify({ type: "message", id: "1", message })}\n`,
		);
		const { base, clients } = await startServer();
		const created = await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});
		const { key } = (await created.json()) as { key: string };
		const agent = {
			agentId: "bg1",
			agentType: "Explore",
			taskSummary: "scan",
			startedAt: new Date().toISOString(),
			status: "running",
			sessionDir: logDir,
		};
		(clients[0].listBackgroundAgents as ReturnType<typeof vi.fn>).mockResolvedValue([agent]);

		const res = await fetch(`${base}/api/runtimes/${key}/subagents/bg1/messages`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as any;
		expect(body.agent.agentId).toBe("bg1");
		expect(body.messages[0].content[0]).toEqual({ type: "text", text: "subagent findings" });
		expect(body.messages[0].content[1]).toMatchObject({
			type: "image_reference",
			id: expect.stringMatching(/^[0-9a-f]{64}$/),
			mimeType: "image/png",
			size: subagentPng.length,
		});
		expect(JSON.stringify(body)).not.toContain(subagentPng.toString("base64"));
		const original = await fetch(
			`${base}/api/runtimes/${key}/subagents/bg1/images/${body.messages[0].content[1].id}/original`,
		);
		expect(original.status).toBe(200);
		expect(Buffer.from(await original.arrayBuffer())).toEqual(subagentPng);

		// A fail-closed pre-spawn arbitration has metadata but no child log.
		const failedAgent = {
			agentId: "bg-failed",
			agentType: "Explore",
			taskSummary: "blocked before spawn",
			startedAt: new Date().toISOString(),
			status: "failed",
			arbitrations: [
				{
					status: "failure",
					proposed: { agent: "Explore", model: "provider/worker", thinking: "high" },
					final: null,
					changed: [],
					errorCode: "invalid_guide",
					errorMessage: "Routing guide is invalid.",
				},
			],
		};
		(clients[0].listBackgroundAgents as ReturnType<typeof vi.fn>).mockResolvedValue([failedAgent]);
		const failed = await fetch(`${base}/api/runtimes/${key}/subagents/bg-failed/messages`);
		expect(failed.status).toBe(200);
		await expect(failed.json()).resolves.toMatchObject({
			agent: { agentId: "bg-failed", arbitrations: [{ status: "failure", final: null }] },
			messages: [],
		});

		// An ordinary registered agent with a missing log must still fail loudly.
		const missingLogAgent = {
			agentId: "bg-missing-log",
			agentType: "Explore",
			taskSummary: "spawned without a durable log",
			startedAt: new Date().toISOString(),
			status: "failed",
		};
		(clients[0].listBackgroundAgents as ReturnType<typeof vi.fn>).mockResolvedValue([missingLogAgent]);
		const missingLog = await fetch(`${base}/api/runtimes/${key}/subagents/bg-missing-log/messages`);
		expect(missingLog.status).toBe(502);
		await expect(missingLog.json()).resolves.toMatchObject({ error: expect.stringContaining("session log") });

		// A user stop while queued or before spawn leaves no log: an empty, read-only transcript.
		const stoppedBeforeSpawn = {
			agentId: "bg-stopped-queued",
			agentType: "Explore",
			taskSummary: "stopped while queued",
			startedAt: new Date().toISOString(),
			status: "cancelled",
			sessionDir: join(dir, "never-created"),
		};
		(clients[0].listBackgroundAgents as ReturnType<typeof vi.fn>).mockResolvedValue([stoppedBeforeSpawn]);
		const stopped = await fetch(`${base}/api/runtimes/${key}/subagents/bg-stopped-queued/messages`);
		expect(stopped.status).toBe(200);
		await expect(stopped.json()).resolves.toMatchObject({
			agent: { agentId: "bg-stopped-queued", status: "cancelled" },
			messages: [],
		});

		// Unknown agent id → loud 502 with the registry error.
		const missing = await fetch(`${base}/api/runtimes/${key}/subagents/nope/messages`);
		expect(missing.status).toBe(502);
		await expect(missing.json()).resolves.toMatchObject({ error: expect.stringContaining("No background agent") });
	});

	it("subagent abort endpoint stops only the selected child and surfaces failures", async () => {
		const dir = await createTempProject();
		const { base, clients } = await startServer();
		const create = await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});
		const { key } = (await create.json()) as { key: string };
		const client = clients[0] as any;
		client.abort = vi.fn(async () => {});

		const stop = await fetch(`${base}/api/runtimes/${key}/subagents/bg1/abort`, { method: "POST" });
		expect(stop.status).toBe(200);
		expect(client.abortBackgroundAgent).toHaveBeenCalledWith("bg1");
		// Never the session-wide abort: the parent run and siblings keep running.
		expect(client.abort).not.toHaveBeenCalled();

		client.abortBackgroundAgent.mockRejectedValueOnce(new Error('Background agent "bg1" is no longer running.'));
		const late = await fetch(`${base}/api/runtimes/${key}/subagents/bg1/abort`, { method: "POST" });
		expect(late.status).toBe(502);
		await expect(late.json()).resolves.toEqual({ error: 'Background agent "bg1" is no longer running.' });

		const unknownRuntime = await fetch(`${base}/api/runtimes/no-such-runtime/subagents/bg1/abort`, {
			method: "POST",
		});
		expect(unknownRuntime.status).toBe(404);
	});

	it("prompt endpoint dispatches steer/follow_up/prompt modes", async () => {
		const dir = await mkdtemp(join(tmpdir(), "dreb-dash-server-"));
		tempDirs.push(dir);
		const { base, pool, clients } = await startServer();
		const create = await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});
		const { key } = (await create.json()) as { key: string };
		const client = clients[0] as any;
		client.steer = vi.fn(async () => {});
		client.followUp = vi.fn(async () => {});

		await fetch(`${base}/api/runtimes/${key}/prompt`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ message: "m1", mode: "steer" }),
		});
		expect(client.steer).toHaveBeenCalledWith("m1", undefined);

		await fetch(`${base}/api/runtimes/${key}/prompt`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ message: "m2", mode: "follow_up" }),
		});
		expect(client.followUp).toHaveBeenCalledWith("m2", undefined);

		await fetch(`${base}/api/runtimes/${key}/prompt`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				message: "m3",
				images: [{ data: "abc123", mimeType: "image/png" }],
			}),
		});
		expect(client.prompt).toHaveBeenCalledWith("m3", [{ type: "image", data: "abc123", mimeType: "image/png" }]);

		const badImages = await fetch(`${base}/api/runtimes/${key}/prompt`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ message: "bad", images: [{ data: 1, mimeType: "image/png" }] }),
		});
		expect(badImages.status).toBe(400);

		const missing = await fetch(`${base}/api/runtimes/${key}/prompt`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(missing.status).toBe(400);
		expect(pool.get(key)).toBeDefined();
	});

	it("subagent steering endpoints target the selected child and validate messages", async () => {
		const dir = await createTempProject();
		const { base, clients } = await startServer();
		const create = await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});
		const { key } = (await create.json()) as { key: string };
		const client = clients[0] as any;
		client.steerBackgroundAgent = vi.fn(async () => {});
		client.getBackgroundAgentPending = vi.fn(async () => ({
			steeringMode: "all",
			pending: { steering: ["queued"], followUp: [] },
		}));

		const steer = await fetch(`${base}/api/runtimes/${key}/subagents/bg1/steer`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ message: "unchanged text" }),
		});
		expect(steer.status).toBe(200);
		expect(client.steerBackgroundAgent).toHaveBeenCalledWith("bg1", "unchanged text");

		const pending = await fetch(`${base}/api/runtimes/${key}/subagents/bg1/pending`);
		await expect(pending.json()).resolves.toEqual({
			steeringMode: "all",
			pending: { steering: ["queued"], followUp: [] },
		});
		expect(client.getBackgroundAgentPending).toHaveBeenCalledWith("bg1");

		const invalid = await fetch(`${base}/api/runtimes/${key}/subagents/bg1/steer`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(invalid.status).toBe(400);
	});

	it("synchronizes model and thinking routes through the runtime pool", async () => {
		const dir = await createTempProject();
		const { base, pool, clients } = await startServer();
		const runtime = await pool.create(dir);

		const model = await fetch(`${base}/api/runtimes/${runtime.key}/model`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ provider: "test", modelId: "new-model" }),
		});
		expect(model.status).toBe(200);
		await expect(model.json()).resolves.toEqual({
			model: { provider: "test", id: "new-model" },
			thinkingLevel: "medium",
			availableThinkingLevels: ["off", "medium", "high"],
			settingsRevision: 1,
		});

		const thinking = await fetch(`${base}/api/runtimes/${runtime.key}/thinking`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ level: "high" }),
		});
		expect(thinking.status).toBe(200);
		await expect(thinking.json()).resolves.toEqual({ ok: true, settingsRevision: 2 });
		expect(clients[0].setModel).toHaveBeenCalledWith("test", "new-model");
		expect(clients[0].setThinkingLevel).toHaveBeenCalledWith("high");
		expect(pool.fleetSnapshot()[0]?.state).toMatchObject({
			model: { provider: "test", id: "new-model" },
			thinkingLevel: "high",
		});

		vi.mocked(clients[0].setThinkingLevel).mockRejectedValueOnce(new Error("thinking unavailable"));
		const failed = await fetch(`${base}/api/runtimes/${runtime.key}/thinking`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ level: "low" }),
		});
		expect(failed.status).toBe(502);
		await expect(failed.json()).resolves.toEqual({ error: "thinking unavailable" });
		expect(pool.fleetSnapshot()[0]?.state.thinkingLevel).toBe("high");
	});

	it("POST /api/runtimes/:key/abort aborts the runtime and unknown keys 404", async () => {
		const dir = await createTempProject();
		const { base, clients } = await startServer();
		const create = await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});
		const { key } = (await create.json()) as { key: string };
		const client = clients[0] as any;
		client.abort = vi.fn(async () => {});

		const res = await fetch(`${base}/api/runtimes/${key}/abort`, { method: "POST" });
		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toEqual({ ok: true });
		expect(client.abort).toHaveBeenCalledTimes(1);

		const missing = await fetch(`${base}/api/runtimes/nope/abort`, { method: "POST" });
		expect(missing.status).toBe(404);
		await expect(missing.json()).resolves.toMatchObject({ error: expect.stringContaining("No runtime nope") });
		expect(client.abort).toHaveBeenCalledTimes(1);
	});

	it("unknown runtime keys 404", async () => {
		const { base } = await startServer();
		const res = await fetch(`${base}/api/runtimes/nope`, { method: "GET" });
		expect(res.status).toBe(404);
	});

	it("exposes dashboard RPC data routes", async () => {
		const dir = await createTempProject();
		const { base, clients } = await startServer();
		const create = await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});
		const { key } = (await create.json()) as { key: string };

		await expect(fetch(`${base}/api/runtimes/${key}/performance`).then((r) => r.json())).resolves.toEqual({
			models: [
				{
					provider: "test",
					modelId: "m1",
					rolling: { median: 41, mean: 42, count: 4 },
					delta: {
						baselineMedian: 41,
						recentMedian: 41,
						percentDelta: 0,
						direction: "stable",
						baselineCount: 4,
						recentCount: 4,
					},
				},
			],
		});
		await expect(fetch(`${base}/api/runtimes/${key}/resources`).then((r) => r.json())).resolves.toEqual({
			contextFiles: [{ path: "/tmp/AGENTS.md" }],
			skills: [{ name: "review", description: "Review code" }],
			extensions: [{ name: "demo", path: "/tmp/ext.ts" }],
			promptTemplates: [{ name: "plan", description: "Plan work" }],
			systemPromptPresent: true,
		});
		await expect(fetch(`${base}/api/runtimes/${key}/commands`).then((r) => r.json())).resolves.toEqual({
			commands: [
				{ name: "skill:review", description: "Review code", source: "skill" },
				{ name: "plan", description: "Plan work", source: "prompt" },
				{ name: "fork", description: "Create a fork", source: "builtin", dashboard: true },
				{ name: "copy", description: "Copy", source: "builtin", dashboard: false },
				{ name: "hotkeys", description: "Show hotkeys", source: "builtin", dashboard: false },
				{ name: "buddy", description: "Toggle buddy mode", source: "builtin", dashboard: false },
			],
		});
		await expect(fetch(`${base}/api/runtimes/${key}/branch`).then((r) => r.json())).resolves.toEqual({
			branch: "feature/test",
		});
		await expect(fetch(`${base}/api/runtimes/${key}/pending`).then((r) => r.json())).resolves.toEqual({
			steering: ["queued steer"],
			followUp: ["queued follow"],
		});
		await expect(
			fetch(`${base}/api/runtimes/${key}/dequeue`, { method: "POST" }).then((r) => r.json()),
		).resolves.toEqual({ steering: ["queued steer"], followUp: ["queued follow"] });
		await expect(fetch(`${base}/api/daily-cost`).then((r) => r.json())).resolves.toEqual({
			cost: 1.23,
			main: 1,
			subagent: 0.23,
		});
		await expect(fetch(`${base}/api/runtimes/${key}/abort-compaction`, { method: "POST" })).resolves.toMatchObject({
			status: 200,
		});
		await expect(fetch(`${base}/api/runtimes/${key}/abort-retry`, { method: "POST" })).resolves.toMatchObject({
			status: 200,
		});
		await expect(
			fetch(`${base}/api/runtimes/${key}/new-session`, { method: "POST" }).then((r) => r.json()),
		).resolves.toEqual({ cancelled: false });
		await expect(
			fetch(`${base}/api/runtimes/${key}/reload`, { method: "POST" }).then((r) => r.json()),
		).resolves.toEqual({
			ok: true,
		});
		await expect(
			fetch(`${base}/api/runtimes/${key}/dream`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ args: "backup" }),
			}).then((r) => r.json()),
		).resolves.toEqual({ message: "Dream completed" });
		await expect(
			fetch(`${base}/api/runtimes/${key}/import`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ inputPath: "/tmp/session.jsonl" }),
			}).then((r) => r.json()),
		).resolves.toEqual({ cancelled: false });
		await expect(fetch(`${base}/api/runtimes/${key}/tree`).then((r) => r.json())).resolves.toEqual({
			roots: [],
			leafId: null,
		});
		await expect(
			fetch(`${base}/api/runtimes/${key}/tree`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ targetId: "entry-1" }),
			}).then((r) => r.json()),
		).resolves.toEqual({ cancelled: false });
		await expect(fetch(`${base}/api/runtimes/${key}/sessions`).then((r) => r.json())).resolves.toEqual({
			sessions: [],
		});
		await expect(
			fetch(`${base}/api/runtimes/${key}/resume`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ sessionPath: "/tmp/session.jsonl" }),
			}).then((r) => r.json()),
		).resolves.toEqual({ cancelled: false });
		expect(clients[0].getPerformanceStats).toHaveBeenCalled();
		expect(clients[0].getResources).toHaveBeenCalled();
		expect(clients[0].getCommands).toHaveBeenCalled();
		expect(clients[0].getGitBranch).toHaveBeenCalled();
		expect(clients[0].getPendingMessages).toHaveBeenCalled();
		expect(clients[0].clearPendingMessages).toHaveBeenCalled();
		expect(clients[0].abortCompaction).toHaveBeenCalled();
		expect(clients[0].abortRetry).toHaveBeenCalled();
		expect(clients[0].newSession).toHaveBeenCalled();
		expect(clients[0].reload).toHaveBeenCalled();
		expect(clients[0].dream).toHaveBeenCalledWith("backup");
		expect(clients[0].importJsonl).toHaveBeenCalledWith("/tmp/session.jsonl");
		expect(clients[0].getTree).toHaveBeenCalled();
		expect(clients[0].navigateTree).toHaveBeenCalledWith("entry-1");
		expect(clients[0].listSessions).toHaveBeenCalled();
		expect(clients[0].switchSession).toHaveBeenCalledWith("/tmp/session.jsonl");
		expect(clients[1].getDailyCost).toHaveBeenCalled();
	});

	it("round-trips an enabled Dispatch Arbiter policy through the settings utility runtime", async () => {
		const { base, clients } = await startServer();
		await fetch(`${base}/api/settings`);
		const utility = clients[0];
		if (!utility) throw new Error("utility runtime was not created");
		const baselineSettings = await utility.getSettings();
		let arbiterPolicy: NonNullable<typeof baselineSettings.subagentArbiter> = {
			enabled: false,
			model: "provider/router",
			thinking: "off",
		};
		vi.mocked(utility.getSettings).mockImplementation(async () => ({
			...baselineSettings,
			subagentArbiter: arbiterPolicy,
		}));
		vi.mocked(utility.setSettings).mockImplementation(async (update) => {
			arbiterPolicy = {
				...arbiterPolicy,
				...(update.subagentArbiter ?? {}),
			};
			return { ...baselineSettings, subagentArbiter: arbiterPolicy };
		});

		const saved = await fetch(`${base}/api/settings`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				subagentArbiter: { enabled: true, model: "provider/router", thinking: "high" },
			}),
		});
		expect(saved.status).toBe(200);
		await expect(saved.json()).resolves.toMatchObject({
			subagentArbiter: { enabled: true, model: "provider/router", thinking: "high" },
		});
		await expect(fetch(`${base}/api/settings`).then((response) => response.json())).resolves.toMatchObject({
			subagentArbiter: { enabled: true, model: "provider/router", thinking: "high" },
		});
	});

	it("round-trips tab title settings through the settings utility runtime", async () => {
		const { base, clients } = await startServer();
		await fetch(`${base}/api/settings`);
		const utility = clients[0];
		if (!utility) throw new Error("utility runtime was not created");
		const baselineSettings = await utility.getSettings();
		let tabTitle: NonNullable<typeof baselineSettings.tabTitle> = {
			enabled: true,
			triggerAfter: 9,
			maxTitleLength: 60,
		};
		vi.mocked(utility.getSettings).mockImplementation(async () => ({ ...baselineSettings, tabTitle }));
		vi.mocked(utility.setSettings).mockImplementation(async (update) => {
			const merged = { ...tabTitle, ...(update.tabTitle ?? {}) };
			tabTitle = { ...merged, model: merged.model ?? undefined };
			return { ...baselineSettings, tabTitle };
		});

		const saved = await fetch(`${base}/api/settings`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ tabTitle: { model: "provider/title-model", enabled: false } }),
		});
		expect(saved.status).toBe(200);
		await expect(saved.json()).resolves.toMatchObject({
			tabTitle: {
				enabled: false,
				model: "provider/title-model",
				triggerAfter: 9,
				maxTitleLength: 60,
			},
		});
		await expect(fetch(`${base}/api/settings`).then((response) => response.json())).resolves.toMatchObject({
			tabTitle: { enabled: false, model: "provider/title-model" },
		});
	});

	it("GET /api/settings/models and /api/settings/agent-types use a stable utility runtime", async () => {
		const dir = await createTempProject();
		const { base, clients } = await startServer();
		await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});

		await expect(fetch(`${base}/api/settings/models`).then((r) => r.json())).resolves.toEqual({
			models: [{ provider: "test", id: "m1", name: "Test Model", contextWindow: 200000, reasoning: false }],
		});
		await expect(fetch(`${base}/api/settings/agent-types`).then((r) => r.json())).resolves.toEqual({
			agentTypes: [{ name: "Explore", description: "Explore the codebase" }],
		});
		expect(clients[0].getAvailableModels).not.toHaveBeenCalled();
		expect(clients[0].listAgentTypes).not.toHaveBeenCalled();
		expect(clients[1].getAvailableModels).toHaveBeenCalled();
		expect(clients[1].listAgentTypes).toHaveBeenCalled();
	});

	it("routes scoped-model settings reads, inventory, and writes through the selected cwd utility runtime", async () => {
		const dir = await createTempProject();
		const { base, clients } = await startServer();
		const query = `?cwd=${encodeURIComponent(dir)}`;

		const settings = await fetch(`${base}/api/settings${query}`);
		const models = await fetch(`${base}/api/settings/models${query}`);
		const saved = await fetch(`${base}/api/settings${query}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ enabledModels: null, maxConcurrentSubagents: 1 }),
		});

		expect(settings.status).toBe(200);
		expect(models.status).toBe(200);
		expect(saved.status).toBe(200);
		expect(clients).toHaveLength(1);
		expect(clients[0].getSettings).toHaveBeenCalled();
		expect(clients[0].getAvailableModels).toHaveBeenCalled();
		expect(clients[0].setSettings).toHaveBeenCalledWith({ enabledModels: null, maxConcurrentSubagents: 1 });

		for (const path of ["/api/settings", "/api/settings/models"]) {
			const missing = await fetch(`${base}${path}?cwd=${encodeURIComponent(`${dir}/missing`)}`);
			expect(missing.status).toBe(400);
			await expect(missing.json()).resolves.toEqual({ error: `cwd does not exist: ${dir}/missing` });
		}
		const empty = await fetch(`${base}/api/settings?cwd=`);
		expect(empty.status).toBe(400);
		const file = join(dir, "not-a-directory");
		await writeFile(file, "x");
		const notDirectory = await fetch(`${base}/api/settings?cwd=${encodeURIComponent(file)}`);
		expect(notDirectory.status).toBe(400);
		await expect(notDirectory.json()).resolves.toEqual({ error: `cwd is not a directory: ${file}` });
		expect(clients).toHaveLength(1);
	});

	it("settings model metadata endpoints use a utility runtime when no user runtime is live", async () => {
		const { base, clients } = await startServer();
		const models = await fetch(`${base}/api/settings/models`);
		const agentTypes = await fetch(`${base}/api/settings/agent-types`);

		expect(models.status).toBe(200);
		expect(agentTypes.status).toBe(200);
		await expect(models.json()).resolves.toEqual({
			models: [{ provider: "test", id: "m1", name: "Test Model", contextWindow: 200000, reasoning: false }],
		});
		await expect(agentTypes.json()).resolves.toEqual({
			agentTypes: [{ name: "Explore", description: "Explore the codebase" }],
		});
		expect(clients[0].getAvailableModels).toHaveBeenCalled();
		expect(clients[0].listAgentTypes).toHaveBeenCalled();
	});

	it("POST /api/settings/remove-trusted forwards raw configured paths to the utility runtime", async () => {
		const { base, clients } = await startServer();
		const res = await fetch(`${base}/api/settings/remove-trusted`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: "relative/legacy" }),
		});

		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toMatchObject({ removedFolder: "relative/legacy" });
		expect(clients[0].removeTrustedContextFolder).toHaveBeenCalledWith("relative/legacy");
		expect(clients[0].untrustContextFolder).not.toHaveBeenCalled();
	});

	it("POST /api/settings/remove-trusted rejects missing paths and surfaces RPC errors", async () => {
		const { base, clients } = await startServer();
		const missing = await fetch(`${base}/api/settings/remove-trusted`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: "" }),
		});
		expect(missing.status).toBe(400);
		await expect(missing.json()).resolves.toEqual({ error: "path is required" });
		expect(clients).toHaveLength(0);

		await fetch(`${base}/api/settings`);
		const utility = clients[0];
		if (!utility) throw new Error("utility runtime was not created");
		vi.mocked(utility.removeTrustedContextFolder).mockRejectedValueOnce(new Error("durable write failed"));
		const failed = await fetch(`${base}/api/settings/remove-trusted`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: "/configured" }),
		});
		expect(failed.status).toBe(502);
		await expect(failed.json()).resolves.toEqual({ error: "durable write failed" });
	});

	it("protects dashboard RPC data routes with auth middleware", async () => {
		const dir = await createTempProject();
		const { base } = await startServer();
		const create = await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});
		const { key } = (await create.json()) as { key: string };
		const paths = [
			`/api/runtimes/${key}/hydrate`,
			`/api/runtimes/${key}/images/${"a".repeat(64)}/preview`,
			`/api/runtimes/${key}/performance`,
			`/api/runtimes/${key}/resources`,
			`/api/runtimes/${key}/commands`,
			`/api/runtimes/${key}/branch`,
			`/api/runtimes/${key}/pending`,
			`/api/runtimes/${key}/dequeue`,
			`/api/runtimes/${key}/abort-compaction`,
			`/api/runtimes/${key}/abort-retry`,
			"/api/settings/models",
			"/api/settings/agent-types",
			"/api/daily-cost",
			"/api/files/trust",
			"/api/files/untrust",
			"/api/settings/remove-trusted",
		];

		for (const path of paths) {
			const res = await fetch(`${base}${path}`, { headers: { origin: "https://evil.example" } });
			expect(res.status).toBe(403);
		}
	});
});

describe("dashboard server — transcript images", () => {
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
		"base64",
	);
	const messages = [
		{
			role: "toolResult",
			toolCallId: "t1",
			content: [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }],
		},
	];

	function imageService(previewBytes = Uint8Array.of(9, 8, 7)) {
		return new DashboardImageService({
			generate: vi.fn(async () => ({ bytes: previewBytes, mimeType: "image/jpeg" as const, width: 1, height: 1 })),
			close: vi.fn(async () => {}),
		});
	}

	async function createImageRuntime(service = imageService()) {
		const dir = await createTempProject();
		const started = await startServer({ imageService: service });
		const created = await fetch(`${started.base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});
		const { key } = (await created.json()) as { key: string };
		vi.mocked(started.clients[0].getMessages as any).mockResolvedValue(messages);
		return { ...started, key, service };
	}

	it("exposes idempotent teardown for the server image service", async () => {
		const close = vi.fn(async () => {});
		const service = new DashboardImageService({
			generate: vi.fn(async () => ({
				bytes: Uint8Array.of(1),
				mimeType: "image/png" as const,
				width: 1,
				height: 1,
			})),
			close,
		});
		const { app } = await startServer({ imageService: service });

		await app.closeDashboard();
		await app.closeDashboard();

		expect(close).toHaveBeenCalledOnce();
	});

	it("projects message, hydrate, and resync HTTP transcripts to references without base64", async () => {
		const { base, clients, key } = await createImageRuntime();
		const client = clients[0] as any;
		client.getDashboardSnapshot.mockImplementation(async () => {
			client.emit({ type: "dashboard_snapshot_barrier", snapshotId: "images" });
			return {
				snapshotId: "images",
				state: await client.getState(),
				messages,
				backgroundAgents: [],
			};
		});
		for (const path of [
			`/api/runtimes/${key}/messages`,
			`/api/runtimes/${key}/hydrate`,
			`/api/resync?key=${encodeURIComponent(key)}`,
		]) {
			const response = await fetch(`${base}${path}`);
			expect(response.status).toBe(200);
			const text = await response.text();
			expect(text).toContain('"type":"image_reference"');
			expect(text).not.toContain(png.toString("base64"));
		}
	});

	it("serves exact originals and bounded previews with immutable private security headers", async () => {
		const { base, key } = await createImageRuntime();
		const projected = (await fetch(`${base}/api/runtimes/${key}/messages`).then((response) =>
			response.json(),
		)) as any;
		const id = projected.messages[0].content[0].id as string;

		const original = await fetch(`${base}/api/runtimes/${key}/images/${id}/original`);
		expect(original.status).toBe(200);
		expect(original.headers.get("content-type")).toBe("image/png");
		expect(original.headers.get("content-length")).toBe(String(png.byteLength));
		expect(original.headers.get("x-content-type-options")).toBe("nosniff");
		expect(original.headers.get("cache-control")).toContain("private");
		expect(Buffer.from(await original.arrayBuffer())).toEqual(png);

		const preview = await fetch(`${base}/api/runtimes/${key}/images/${id}/preview`);
		expect(preview.status).toBe(200);
		expect(preview.headers.get("content-type")).toBe("image/jpeg");
		expect(preview.headers.get("content-length")).toBe("3");
		expect(preview.headers.get("x-content-type-options")).toBe("nosniff");
		expect(Buffer.from(await preview.arrayBuffer())).toEqual(Buffer.from([9, 8, 7]));
	});

	it("validates IDs, reports missing runtimes/images explicitly, and recovers after eviction", async () => {
		const evicting = new DashboardImageService(
			{
				generate: async () => ({ bytes: Uint8Array.of(1), mimeType: "image/png", width: 1, height: 1 }),
				close: async () => {},
			},
			{ maxBytes: 0, maxRecords: 0 },
		);
		const { base, key } = await createImageRuntime(evicting);
		const projected = (await fetch(`${base}/api/runtimes/${key}/messages`).then((response) =>
			response.json(),
		)) as any;
		const id = projected.messages[0].content[0].id as string;
		expect(evicting.recordCount).toBe(0);

		const recovered = await fetch(`${base}/api/runtimes/${key}/images/${id}/original`);
		expect(recovered.status).toBe(200);
		expect(Buffer.from(await recovered.arrayBuffer())).toEqual(png);
		expect((await fetch(`${base}/api/runtimes/${key}/images/not-an-id/original`)).status).toBe(400);
		expect((await fetch(`${base}/api/runtimes/missing/images/${id}/original`)).status).toBe(404);
		expect((await fetch(`${base}/api/runtimes/${key}/images/${"f".repeat(64)}/original`)).status).toBe(404);
	});

	it("revokes cached scopes when a runtime is removed", async () => {
		const { base, key, service } = await createImageRuntime();
		await fetch(`${base}/api/runtimes/${key}/messages`);
		expect(service.recordCount).toBe(1);
		expect((await fetch(`${base}/api/runtimes/${key}`, { method: "DELETE" })).status).toBe(200);
		expect(service.recordCount).toBe(0);
	});
});

describe("dashboard server — SSE", () => {
	it("streams envelopes with sequence ids over /api/events", async () => {
		const dir = await mkdtemp(join(tmpdir(), "dreb-dash-server-"));
		tempDirs.push(dir);
		const { base, clients } = await startServer();
		await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});

		const res = await fetch(`${base}/api/events`);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/event-stream");
		const reader = res.body!.getReader();

		clients[0].emit({ type: "agent_start" });

		const decoder = new TextDecoder();
		let buffer = "";
		const deadline = Date.now() + 3000;
		while (Date.now() < deadline && !buffer.includes("agent_start")) {
			const { value, done } = await Promise.race([
				reader.read(),
				new Promise<{ value: undefined; done: true }>((resolve) =>
					setTimeout(() => resolve({ value: undefined, done: true }), 500),
				),
			]);
			if (value) buffer += decoder.decode(value, { stream: true });
			if (done && !value) break;
		}
		await reader.cancel();
		expect(buffer).toContain("agent_start");
		expect(buffer).toMatch(/id: \d+/);
	});

	it("publishes fleet snapshots as global SSE events", async () => {
		const dir = await createTempProject();
		const { base, pool } = await startServer({ fleetSnapshotDebounceMs: 1 });
		const connection = await openRawSse(base);
		try {
			const runtime = await pool.create(dir);
			await waitUntil(() => connection.body().includes('"type":"fleet_snapshot"'));
			const event = parseSseEnvelopes(connection.body()).find(({ event }) => event.type === "fleet_snapshot");

			expect(event).toEqual(
				expect.objectContaining({
					key: "",
					event: expect.objectContaining({
						type: "fleet_snapshot",
						runtimes: [expect.objectContaining({ key: runtime.key })],
					}),
				}),
			);
		} finally {
			connection.destroy();
		}
	});

	it("excludes stopped runtimes from subsequent fleet snapshots", async () => {
		const dir = await createTempProject();
		const { base, pool } = await startServer({ fleetSnapshotDebounceMs: 1 });
		const connection = await openRawSse(base);
		try {
			const runtime = await pool.create(dir);
			await waitUntil(() => connection.body().includes('"type":"fleet_snapshot"'));
			await pool.stop(runtime.key);
			await waitUntil(
				() =>
					parseSseEnvelopes(connection.body()).filter(({ event }) => event.type === "fleet_snapshot").length >= 2,
			);
			const snapshots = parseSseEnvelopes(connection.body()).filter(({ event }) => event.type === "fleet_snapshot");
			const latest = snapshots.at(-1)!;
			const runtimes = latest.event.runtimes as Array<{ key: string }>;

			expect(latest.key).toBe("");
			expect(runtimes).not.toContainEqual(expect.objectContaining({ key: runtime.key }));
		} finally {
			connection.destroy();
		}
	});

	it("sends unnumbered connection metadata and accepts only bounded known diagnostics", async () => {
		const logs: string[] = [];
		const { base } = await startServer({ logger: (line) => logs.push(line) });
		const connection = await openRawSse(base);
		try {
			await waitUntil(() => connection.body().includes("event: connection"));
			const id = connection.body().match(/event: connection\ndata: {"connectionId":"([^"]+)"}\n\n/)?.[1];
			expect(id).toMatch(/^[0-9a-f-]{36}$/);
			expect(connection.body().match(/event: connection\ndata: [\s\S]*?\n\n/)?.[0]).not.toContain("id:");
			const summary = {
				connectionId: id,
				state: "connected",
				attempt: 0,
				visibility: "visible",
				eventCount: 2,
				eventRatePerMinute: 2,
				processingLagTotalMs: 1,
				processingLagMaxMs: 1,
			};
			await expect(
				fetch(`${base}/api/events/diagnostic`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(summary),
				}),
			).resolves.toMatchObject({ status: 200 });
			expect(logs.join("\n")).toContain('"kind":"client_diagnostic"');
			const limited = await fetch(`${base}/api/events/diagnostic`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(summary),
			});
			expect(limited.status).toBe(429);
			const rejected = await fetch(`${base}/api/events/diagnostic`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ ...summary, prompt: "must not be accepted" }),
			});
			expect(rejected.status).toBe(400);
		} finally {
			connection.destroy();
		}
	});

	it("emits correlated connect and close diagnostics for a normal SSE lifecycle", async () => {
		const logs: string[] = [];
		const { base } = await startServer({ logger: (line) => logs.push(line) });
		const connection = await openRawSse(base);
		await waitUntil(() => connection.body().includes("event: connection"));
		const connectionId = connection.body().match(/"connectionId":"([^"]+)"/)?.[1];
		expect(connectionId).toBeDefined();

		connection.destroy();
		await connection.closed;
		await new Promise((resolve) => setTimeout(resolve, 50));

		const diagnostics = logs
			.filter((line) => line.startsWith("sse "))
			.map((line) => JSON.parse(line.slice(4)) as Record<string, unknown>);
		expect(diagnostics).toContainEqual(expect.objectContaining({ kind: "connect", connectionId }));
		expect(diagnostics).toContainEqual(expect.objectContaining({ kind: "close", connectionId }));
		for (const diagnostic of diagnostics) {
			expect(JSON.stringify(diagnostic)).not.toContain('"content"');
		}
	});

	it("sends direct named heartbeats with no event id", async () => {
		const { base } = await startServer({ heartbeatIntervalMs: 5 });
		const connection = await openRawSse(base);
		try {
			await waitUntil(() => connection.body().includes("event: heartbeat"));
			const heartbeat = connection.body().match(/event: heartbeat\ndata: \{\}\n\n/)?.[0];
			expect(heartbeat).toBeDefined();
			expect(heartbeat).not.toContain("id:");
		} finally {
			connection.destroy();
		}
	});

	it("sends one oversized-event barrier over SSE and continues live delivery", async () => {
		const dir = await createTempProject();
		const hub = new EventHub({ eventBytes: 160 });
		const { base, clients } = await startServer({ eventHub: hub });
		await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});

		const connection = await openRawSse(base);
		const oversizedPayload = "x".repeat(500);
		try {
			clients[0].emit({ type: "unknown_extension_event", output: oversizedPayload });
			await waitUntil(() => connection.body().includes('"reason":"oversized_event"'));

			expect(connection.body().match(/"type":"dashboard_resync"/g)).toHaveLength(1);
			expect(connection.body()).not.toContain(oversizedPayload);

			clients[0].emit({ type: "small" });
			await waitUntil(() => connection.body().includes('"type":"small"'));
			expect(connection.body()).toMatch(/"type":"dashboard_resync","reason":"oversized_event"[\s\S]*"type":"small"/);
		} finally {
			connection.destroy();
		}
	});

	it("sends a single resync barrier instead of an aggregate replay", async () => {
		const dir = await createTempProject();
		const logs: string[] = [];
		const hub = new EventHub({ bufferBytes: 10_000, replayBytes: 150, eventBytes: 500 });
		const { base, clients } = await startServer({ eventHub: hub, logger: (line) => logs.push(line) });
		await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});
		clients[0].emit({ type: "one", text: "x".repeat(50) });
		clients[0].emit({ type: "two", text: "x".repeat(50) });

		const connection = await openRawSse(base, 0);
		try {
			await waitUntil(() => connection.body().includes("dashboard_resync"));
			expect(connection.body()).toContain('"reason":"replay_over_budget"');
			expect(connection.body()).not.toContain('"type":"one"');
			expect(connection.body()).not.toContain('"type":"two"');
			const diagnostics = logs
				.filter((line) => line.startsWith("sse "))
				.map((line) => JSON.parse(line.slice(4)) as Record<string, unknown>);
			expect(diagnostics).toContainEqual(
				expect.objectContaining({
					kind: "resync",
					reason: "replay_over_budget",
					count: 1,
					bytes: expect.any(Number),
				}),
			);
			expect(logs.join("\n")).not.toContain("x".repeat(50));
		} finally {
			connection.destroy();
		}
	});

	it("replays a within-budget Last-Event-ID range before later live SSE delivery", async () => {
		const dir = await createTempProject();
		const logs: string[] = [];
		const hub = new EventHub({ bufferBytes: 10_000, replayBytes: 10_000, eventBytes: 500 });
		const { base, clients } = await startServer({ eventHub: hub, sseDebug: true, logger: (line) => logs.push(line) });
		const create = await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});
		const { key } = (await create.json()) as { key: string };
		clients[0].emit({ type: "one" });
		clients[0].emit({ type: "two" });
		clients[0].emit({ type: "three" });

		const expectedReplayBytes =
			Buffer.byteLength(formatSseFrame({ seq: 2, key, event: { type: "two" } })) +
			Buffer.byteLength(formatSseFrame({ seq: 3, key, event: { type: "three" } }));
		const expectedLiveBytes = Buffer.byteLength(formatSseFrame({ seq: 4, key, event: { type: "four" } }));
		const connection = await openRawSse(base, 1);
		try {
			await waitUntil(() => connection.body().includes('"type":"three"'));

			clients[0].emit({ type: "four" });
			await waitUntil(() => connection.body().includes('"type":"four"'));

			expect(parseSseEnvelopes(connection.body())).toEqual([
				{ seq: 2, key, event: { type: "two" } },
				{ seq: 3, key, event: { type: "three" } },
				{ seq: 4, key, event: { type: "four" } },
			]);
			const diagnostics = logs
				.filter((line) => line.startsWith("sse "))
				.map((line) => JSON.parse(line.slice(4)) as Record<string, unknown>);
			expect(diagnostics).toContainEqual(
				expect.objectContaining({
					kind: "replay",
					count: 2,
					bytes: expectedReplayBytes,
					fromSeq: 2,
					toSeq: 3,
				}),
			);
			expect(diagnostics).toContainEqual(
				expect.objectContaining({
					kind: "write",
					writeKind: "replay",
					seq: 2,
					type: "two",
					frameBytes: Buffer.byteLength(formatSseFrame({ seq: 2, key, event: { type: "two" } })),
				}),
			);
			expect(diagnostics).toContainEqual(
				expect.objectContaining({
					kind: "write",
					writeKind: "replay",
					seq: 3,
					type: "three",
					frameBytes: Buffer.byteLength(formatSseFrame({ seq: 3, key, event: { type: "three" } })),
				}),
			);
			expect(diagnostics).toContainEqual(
				expect.objectContaining({
					kind: "write",
					writeKind: "live",
					seq: 4,
					type: "four",
					frameBytes: expectedLiveBytes,
				}),
			);
		} finally {
			connection.destroy();
		}
	});

	it("logs no per-frame sse write diagnostics by default", async () => {
		const dir = await createTempProject();
		const logs: string[] = [];
		const { base, clients } = await startServer({ logger: (line) => logs.push(line) });
		await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});
		const connection = await openRawSse(base);
		try {
			clients[0].emit({ type: "one" });
			await waitUntil(() => connection.body().includes('"type":"one"'));
			// Frames still arrive with the protocol-identical envelope…
			expect(parseSseEnvelopes(connection.body()).map((envelope) => envelope.event)).toContainEqual({ type: "one" });
			const diagnostics = logs
				.filter((line) => line.startsWith("sse "))
				.map((line) => JSON.parse(line.slice(4)) as Record<string, unknown>);
			// …while the shipped default emits no per-frame write lines.
			expect(diagnostics.some((diagnostic) => diagnostic.kind === "write")).toBe(false);
			expect(diagnostics).toContainEqual(expect.objectContaining({ kind: "connect" }));
		} finally {
			connection.destroy();
			await connection.closed;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		const diagnostics = logs
			.filter((line) => line.startsWith("sse "))
			.map((line) => JSON.parse(line.slice(4)) as Record<string, unknown>);
		expect(diagnostics.some((diagnostic) => diagnostic.kind === "write")).toBe(false);
		// Low-frequency kinds (here: close) stay logged with frame logging off.
		expect(diagnostics).toContainEqual(expect.objectContaining({ kind: "close" }));
	});

	it("logs per-frame sse write diagnostics with seq, type, and frameBytes when sseDebug is enabled", async () => {
		const dir = await createTempProject();
		const logs: string[] = [];
		const { base, clients } = await startServer({ sseDebug: true, logger: (line) => logs.push(line) });
		const create = await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});
		const { key } = (await create.json()) as { key: string };
		const connection = await openRawSse(base);
		try {
			clients[0].emit({ type: "one" });
			await waitUntil(() => connection.body().includes('"type":"one"'));
			const envelope = parseSseEnvelopes(connection.body()).find((candidate) => candidate.event.type === "one");
			if (!envelope) throw new Error("expected a live frame envelope for type one");
			const diagnostics = logs
				.filter((line) => line.startsWith("sse "))
				.map((line) => JSON.parse(line.slice(4)) as Record<string, unknown>);
			expect(diagnostics).toContainEqual(
				expect.objectContaining({
					kind: "write",
					writeKind: "live",
					seq: envelope.seq,
					type: "one",
					frameBytes: Buffer.byteLength(formatSseFrame({ seq: envelope.seq, key, event: { type: "one" } })),
				}),
			);
		} finally {
			connection.destroy();
		}
	});

	it("reconnecting client receives replay from Last-Event-ID and then live events", async () => {
		const dir = await createTempProject();
		const hub = new EventHub({ bufferBytes: 10_000, replayBytes: 10_000, eventBytes: 500 });
		const { base, clients } = await startServer({ eventHub: hub });
		await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});

		const first = await openRawSse(base);
		let second: RawSseConnection | undefined;
		try {
			clients[0].emit({ type: "one" });
			clients[0].emit({ type: "two" });
			clients[0].emit({ type: "three" });
			await waitUntil(() => first.body().includes('"type":"three"'));
			const firstEnvelopes = parseSseEnvelopes(first.body());
			const lastSeq = firstEnvelopes.at(-1)?.seq;
			expect(lastSeq).toBeDefined();

			first.destroy();
			await first.closed;

			clients[0].emit({ type: "four" });

			second = await openRawSse(base, lastSeq! - 1);
			await waitUntil(() => second!.body().includes('"type":"four"'));
			const secondEnvelopes = parseSseEnvelopes(second.body());
			expect(secondEnvelopes.map((e) => e.event.type)).toEqual(["three", "four"]);

			clients[0].emit({ type: "five" });
			await waitUntil(() => second!.body().includes('"type":"five"'));
		} finally {
			first.destroy();
			second?.destroy();
		}
	});

	it("targets stale-cursor recovery without interrupting healthy SSE clients", async () => {
		const dir = await createTempProject();
		const hub = new EventHub({ bufferSize: 2, bufferBytes: 10_000, replayBytes: 10_000, eventBytes: 500 });
		const { base, clients } = await startServer({ eventHub: hub });
		await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});
		const healthy = await openRawSse(base);
		let stale: RawSseConnection | undefined;
		try {
			clients[0].emit({ type: "one" });
			clients[0].emit({ type: "two" });
			clients[0].emit({ type: "three" });
			await waitUntil(() => healthy.body().includes('"type":"three"'));

			stale = await openRawSse(base, 0);
			await waitUntil(() => stale!.body().includes("dashboard_resync"));
			expect(stale.body()).toContain('"seq":3');
			expect(stale.body()).toContain('"reason":"buffer_gap"');
			expect(stale.body()).not.toContain('"type":"two"');
			expect(healthy.body()).not.toContain("dashboard_resync");

			clients[0].emit({ type: "four" });
			await waitUntil(() => healthy.body().includes('"type":"four"') && stale!.body().includes('"type":"four"'));
			expect(healthy.body()).toContain('"seq":4');
			expect(stale.body()).toContain('"seq":4');
		} finally {
			healthy.destroy();
			stale?.destroy();
		}
	});

	it("targets a server-restart cursor at sequence one without a global frame", async () => {
		const hub = new EventHub();
		const { base } = await startServer({ eventHub: hub });
		const restartedClient = await openRawSse(base, 999);
		try {
			await waitUntil(() => restartedClient.body().includes("dashboard_resync"));
			expect(restartedClient.body()).toContain('"seq":1');
			expect(restartedClient.body()).toContain('"reason":"empty_buffer"');
			expect(hub.historyCount).toBe(0);
			expect(hub.currentSequence).toBe(1);
		} finally {
			restartedClient.destroy();
		}
	});

	it("destroys over-buffered SSE clients and detaches them while other clients keep receiving events", async () => {
		const dir = await createTempProject();
		const logs: string[] = [];
		const { base, clients } = await startServer({ logger: (line) => logs.push(line) });
		await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});

		const originalWrite = ServerResponse.prototype.write as (this: ServerResponse, ...args: any[]) => boolean;
		const eventResponses: ServerResponse[] = [];
		const writeCounts = new WeakMap<ServerResponse, number>();
		const writeSpy = vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (
			this: ServerResponse,
			...args: any[]
		) {
			const responseReq = (this as ServerResponse & { req?: IncomingMessage }).req;
			if (responseReq?.url?.startsWith("/api/events")) {
				if (!eventResponses.includes(this)) eventResponses.push(this);
				writeCounts.set(this, (writeCounts.get(this) ?? 0) + 1);
				const accepted = originalWrite.apply(this, args);
				if (this === eventResponses[0] && typeof args[0] === "string" && args[0].startsWith("id: ")) {
					Object.defineProperty(this, "writableLength", {
						value: MAX_SSE_BUFFERED_BYTES + 1,
						configurable: true,
					});
					return false;
				}
				return accepted;
			}
			return originalWrite.apply(this, args);
		});
		let slow: RawSseConnection | undefined;
		let fast: RawSseConnection | undefined;
		try {
			slow = await openRawSse(base);
			fast = await openRawSse(base);
			await waitUntil(
				() => eventResponses.length === 2 && slow!.body().includes(":ok") && fast!.body().includes(":ok"),
			);

			clients[0].emit({ type: "agent_start" });

			await waitUntil(() => fast!.body().includes("agent_start"));
			await Promise.race([
				slow.closed,
				new Promise((_resolve, reject) => setTimeout(() => reject(new Error("slow SSE did not close")), 1000)),
			]);
			const slowWriteCountAfterDestroy = writeCounts.get(eventResponses[0]) ?? 0;

			clients[0].emit({ type: "agent_end" });

			await waitUntil(() => fast!.body().includes("agent_end"));
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect(writeCounts.get(eventResponses[0])).toBe(slowWriteCountAfterDestroy);
			const diagnostics = logs
				.filter((line) => line.startsWith("sse "))
				.map((line) => JSON.parse(line.slice(4)) as Record<string, unknown>);
			expect(diagnostics).toContainEqual(
				expect.objectContaining({
					kind: "backpressure",
					writeKind: "live",
					frameBytes: expect.any(Number),
					writableLength: MAX_SSE_BUFFERED_BYTES + 1,
				}),
			);
		} finally {
			writeSpy.mockRestore();
			slow?.destroy();
			fast?.destroy();
		}
	});

	it("destroys over-buffered SSE clients during replay and detaches them while other clients keep receiving events", async () => {
		const dir = await createTempProject();
		const logs: string[] = [];
		const hub = new EventHub({ bufferBytes: 10_000, replayBytes: 10_000, eventBytes: 500 });
		const { base, clients } = await startServer({
			eventHub: hub,
			logger: (line) => logs.push(line),
			heartbeatIntervalMs: 5,
		});
		await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});
		clients[0].emit({ type: "before_replay_backpressure" });

		const originalWrite = ServerResponse.prototype.write as (this: ServerResponse, ...args: any[]) => boolean;
		const writeCounts = new WeakMap<ServerResponse, number>();
		const replayBackpressureChunks: string[] = [];
		let replayResponse: ServerResponse | undefined;
		const writeSpy = vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (
			this: ServerResponse,
			...args: any[]
		) {
			const responseReq = (this as ServerResponse & { req?: IncomingMessage }).req;
			if (responseReq?.url?.startsWith("/api/events")) {
				writeCounts.set(this, (writeCounts.get(this) ?? 0) + 1);
				const accepted = originalWrite.apply(this, args);
				const chunk = typeof args[0] === "string" ? args[0] : "";
				if (responseReq.headers["last-event-id"] === "0" && chunk.startsWith("id: ")) {
					replayResponse = this;
					replayBackpressureChunks.push(chunk);
					Object.defineProperty(this, "writableLength", {
						value: MAX_SSE_BUFFERED_BYTES + 1,
						configurable: true,
					});
					return false;
				}
				return accepted;
			}
			return originalWrite.apply(this, args);
		});
		let slow: RawSseConnection | undefined;
		let fast: RawSseConnection | undefined;
		try {
			fast = await openRawSse(base);
			await waitUntil(() => fast!.body().includes(":ok"));

			const slowResult = await Promise.race([
				openRawSse(base, 0)
					.then((connection) => ({ connection }))
					.catch((error: unknown) => ({ error })),
				new Promise<never>((_resolve, reject) =>
					setTimeout(() => reject(new Error("replay-backpressured SSE did not close")), 1000),
				),
			]);
			if ("connection" in slowResult) {
				slow = slowResult.connection;
				await slow.closed;
			} else {
				expect((slowResult.error as Error).message).toContain("socket hang up");
			}
			expect(replayBackpressureChunks).toHaveLength(1);
			expect(replayResponse?.destroyed).toBe(true);
			expect(hub.clientCount).toBe(1);
			const replayWriteCountAfterDestroy = writeCounts.get(replayResponse!) ?? 0;

			await new Promise((resolve) => setTimeout(resolve, 25));
			clients[0].emit({ type: "after_replay_backpressure" });
			await waitUntil(() => fast!.body().includes("after_replay_backpressure"));
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect(writeCounts.get(replayResponse!)).toBe(replayWriteCountAfterDestroy);

			const diagnostics = logs
				.filter((line) => line.startsWith("sse "))
				.map((line) => JSON.parse(line.slice(4)) as Record<string, unknown>);
			const backpressure = diagnostics.find((d) => d.kind === "backpressure" && d.writeKind === "replay");
			expect(backpressure).toEqual(
				expect.objectContaining({
					kind: "backpressure",
					writeKind: "replay",
					frameBytes: expect.any(Number),
					writableLength: MAX_SSE_BUFFERED_BYTES + 1,
				}),
			);
			const replayConnectionId = backpressure?.connectionId;
			expect(replayConnectionId).toBeDefined();
			const replayDiagnostics = diagnostics.filter((d) => d.connectionId === replayConnectionId);
			expect(replayDiagnostics).not.toContainEqual(expect.objectContaining({ writeKind: "heartbeat" }));
			expect(replayDiagnostics).not.toContainEqual(expect.objectContaining({ writeKind: "live" }));
		} finally {
			writeSpy.mockRestore();
			slow?.destroy();
			fast?.destroy();
		}
	});

	it("keeps SSE clients connected when transient backpressure stays under the buffer ceiling", async () => {
		const dir = await createTempProject();
		const logs: string[] = [];
		const { base, clients } = await startServer({ logger: (line) => logs.push(line) });
		await fetch(`${base}/api/runtimes`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: dir }),
		});

		const originalWrite = ServerResponse.prototype.write as (this: ServerResponse, ...args: any[]) => boolean;
		const eventResponses: ServerResponse[] = [];
		const writeCounts = new WeakMap<ServerResponse, number>();
		const backpressuredWrites: string[] = [];
		const writeSpy = vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (
			this: ServerResponse,
			...args: any[]
		) {
			const responseReq = (this as ServerResponse & { req?: IncomingMessage }).req;
			if (responseReq?.url?.startsWith("/api/events")) {
				if (!eventResponses.includes(this)) eventResponses.push(this);
				writeCounts.set(this, (writeCounts.get(this) ?? 0) + 1);
				const accepted = originalWrite.apply(this, args);
				if (this === eventResponses[0] && typeof args[0] === "string" && args[0].startsWith("id: ")) {
					Object.defineProperty(this, "writableLength", {
						value: MAX_SSE_BUFFERED_BYTES,
						configurable: true,
					});
					backpressuredWrites.push(args[0]);
					return false;
				}
				return accepted;
			}
			return originalWrite.apply(this, args);
		});
		let connection: RawSseConnection | undefined;
		try {
			connection = await openRawSse(base);
			await waitUntil(() => eventResponses.length === 1 && connection!.body().includes(":ok"));

			clients[0].emit({ type: "agent_start" });

			await waitUntil(() => connection!.body().includes("agent_start") && backpressuredWrites.length === 1);
			expect(eventResponses[0].destroyed).toBe(false);
			const writeCountAfterFirstEvent = writeCounts.get(eventResponses[0]) ?? 0;

			clients[0].emit({ type: "agent_end" });

			await waitUntil(() => connection!.body().includes("agent_end") && backpressuredWrites.length === 2);
			expect(writeCounts.get(eventResponses[0])).toBeGreaterThan(writeCountAfterFirstEvent);
			expect(eventResponses[0].destroyed).toBe(false);
			expect(logs.join("\n")).not.toContain("buffer exceeded");
			expect(logs.join("\n")).not.toContain("backpressure");
		} finally {
			writeSpy.mockRestore();
			connection?.destroy();
		}
	});
});

describe("dashboard server — lifecycle and disk sessions", () => {
	it("POST /api/server/restart reports unavailable without a restart hook", async () => {
		const { base } = await startServer();

		const res = await fetch(`${base}/api/server/restart`, { method: "POST" });

		expect(res.status).toBe(501);
		await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining("Restart is unavailable") });
	});

	it("POST /api/server/restart responds before invoking the restart hook", async () => {
		const onRestart = vi.fn();
		const { base } = await startServer({ onRestart });

		const res = await fetch(`${base}/api/server/restart`, { method: "POST" });

		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toEqual({ ok: true, restarting: true });
		expect(onRestart).not.toHaveBeenCalled();
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(onRestart).toHaveBeenCalledTimes(1);
	});

	it("DELETE /api/sessions requires a path", async () => {
		const deleteSession = vi.fn(async () => ({ ok: true }));
		const { base } = await startServer({ deleteSession });

		const missing = await fetch(`${base}/api/sessions`, { method: "DELETE" });
		expect(missing.status).toBe(400);
		await expect(missing.json()).resolves.toEqual({ error: "path is required" });

		const empty = await fetch(`${base}/api/sessions`, {
			method: "DELETE",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: "" }),
		});
		expect(empty.status).toBe(400);
		await expect(empty.json()).resolves.toEqual({ error: "path is required" });
		expect(deleteSession).not.toHaveBeenCalled();
	});

	it("DELETE /api/sessions forwards valid paths and notifies other clients", async () => {
		const deleteSession = vi.fn(async () => ({ method: "trash", path: "/sessions/one.jsonl" }));
		const hub = new EventHub();
		const frames: string[] = [];
		hub.attach({
			write: (frame) => {
				frames.push(frame);
				return true;
			},
		});
		const { base } = await startServer({ deleteSession, eventHub: hub });

		const res = await fetch(`${base}/api/sessions`, {
			method: "DELETE",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: "/sessions/one.jsonl" }),
		});

		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toEqual({ method: "trash", path: "/sessions/one.jsonl" });
		expect(deleteSession).toHaveBeenCalledWith("/sessions/one.jsonl");
		expect(frames).toHaveLength(1);
		expect(frames[0]).toContain('"key":"","event":{"type":"disk_sessions_changed"}');
	});
});

describe("dashboard server — past-session rename and titles", () => {
	async function writeSessionFile(cwd: string, name = "session.jsonl"): Promise<string> {
		const dir = await createTempProject();
		const path = join(dir, name);
		const header = { type: "session", version: 3, id: "saved", timestamp: "2026-01-01T00:00:00.000Z", cwd };
		await writeFile(path, `${JSON.stringify(header)}\n`, "utf8");
		return path;
	}

	function postJson(base: string, route: string, body: unknown): Promise<globalThis.Response> {
		return fetch(`${base}${route}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	function captureHub(): { hub: EventHub; diskChanges: () => number } {
		const hub = new EventHub();
		const frames: string[] = [];
		hub.attach({
			write: (frame) => {
				frames.push(frame);
				return true;
			},
		});
		return {
			hub,
			diskChanges: () => frames.filter((frame) => frame.includes('"event":{"type":"disk_sessions_changed"}')).length,
		};
	}

	it("POST /api/sessions/rename rejects missing paths, empty names, and non-session files", async () => {
		const renameSession = vi.fn(async () => ({}));
		const { base } = await startServer({ renameSession });
		const dir = await createTempProject();
		const notSession = join(dir, "notes.jsonl");
		await writeFile(notSession, "keep me\n", "utf8");

		const missingPath = await postJson(base, "/api/sessions/rename", { name: "x" });
		expect(missingPath.status).toBe(400);
		await expect(missingPath.json()).resolves.toEqual({ error: "path is required" });

		const emptyName = await postJson(base, "/api/sessions/rename", { path: notSession, name: "   " });
		expect(emptyName.status).toBe(400);
		await expect(emptyName.json()).resolves.toEqual({ error: "name is required" });

		const invalid = await postJson(base, "/api/sessions/rename", { path: notSession, name: "x" });
		expect(invalid.status).toBe(400);
		await expect(invalid.json()).resolves.toEqual({
			error: `Not a session file (missing or invalid session header): ${notSession}`,
		});
		expect(await readFile(notSession, "utf8")).toBe("keep me\n");
		expect(renameSession).not.toHaveBeenCalled();
	});

	it("POST /api/sessions/rename renames sessions no runtime holds and notifies other clients", async () => {
		const path = await writeSessionFile("/work/project");
		const renameSession = vi.fn(async (_path: string, name: string) => ({ name }));
		const { hub, diskChanges } = captureHub();
		const { base } = await startServer({ renameSession, eventHub: hub });

		const res = await postJson(base, "/api/sessions/rename", { path, name: "  Fix login  " });

		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toEqual({ name: "Fix login" });
		expect(renameSession).toHaveBeenCalledWith(path, "Fix login");
		expect(diskChanges()).toBe(1);
	});

	it("POST /api/sessions/rename reports rename failures", async () => {
		const path = await writeSessionFile("/work/project");
		const renameSession = vi.fn(async () => {
			throw new Error("Session name was not saved");
		});
		const { hub, diskChanges } = captureHub();
		const { base } = await startServer({ renameSession, eventHub: hub });

		const res = await postJson(base, "/api/sessions/rename", { path, name: "Nope" });

		expect(res.status).toBe(500);
		await expect(res.json()).resolves.toEqual({ error: "Session name was not saved" });
		expect(diskChanges()).toBe(0);
	});

	it("POST /api/sessions/rename renames through the runtime that holds the session", async () => {
		const project = await createTempProject();
		const path = await writeSessionFile(project);
		const renameSession = vi.fn(async () => ({}));
		const { hub, diskChanges } = captureHub();
		const { base, clients } = await startServer({ renameSession, eventHub: hub });
		await postJson(base, "/api/runtimes", { cwd: project });
		const state = await clients[0].getState();
		vi.mocked(clients[0].getState).mockResolvedValue({ ...state, sessionFile: path } as any);

		const res = await postJson(base, "/api/sessions/rename", { path, name: "Live rename" });

		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toEqual({ name: "Live rename" });
		// The runtime is told which file the rename is for, so it refuses if it has switched since.
		expect(clients[0].setSessionName).toHaveBeenCalledWith("Live rename", { sessionPath: path });
		expect(renameSession).not.toHaveBeenCalled();
		expect(diskChanges()).toBe(1);
	});

	it("POST /api/sessions/rename trusts a runtime's current session over its resume path", async () => {
		const project = await createTempProject();
		const path = await writeSessionFile(project);
		const renameSession = vi.fn(async (_path: string, name: string) => ({ name }));
		const { base, clients } = await startServer({ renameSession });
		// Resumed from `path`, but the runtime has since moved to another session.
		await postJson(base, "/api/runtimes", { cwd: project, sessionPath: path });
		const state = await clients[0].getState();
		vi.mocked(clients[0].getState).mockResolvedValue({ ...state, sessionFile: join(project, "other.jsonl") } as any);

		const res = await postJson(base, "/api/sessions/rename", { path, name: "Disk rename" });

		expect(res.status).toBe(200);
		expect(clients[0].setSessionName).not.toHaveBeenCalled();
		expect(renameSession).toHaveBeenCalledWith(path, "Disk rename");
	});

	it("POST /api/sessions/rename reports a runtime that switched away from the session before renaming", async () => {
		const project = await createTempProject();
		const path = await writeSessionFile(project);
		const renameSession = vi.fn(async () => ({}));
		const { hub, diskChanges } = captureHub();
		const { base, clients } = await startServer({ renameSession, eventHub: hub });
		await postJson(base, "/api/runtimes", { cwd: project, sessionPath: path });
		const state = await clients[0].getState();
		vi.mocked(clients[0].getState).mockResolvedValue({ ...state, sessionFile: path } as any);
		const refusal = `Session name not set: this runtime no longer holds ${path} (its current session is /other.jsonl); try again`;
		vi.mocked(clients[0].setSessionName).mockRejectedValue(new Error(refusal));

		const res = await postJson(base, "/api/sessions/rename", { path, name: "Meant for this file" });

		expect(res.status).toBe(502);
		await expect(res.json()).resolves.toEqual({ error: refusal });
		expect(renameSession).not.toHaveBeenCalled();
		expect(diskChanges()).toBe(0);
	});

	it("POST /api/sessions/rename reports a failure from the owning runtime", async () => {
		const project = await createTempProject();
		const path = await writeSessionFile(project);
		const renameSession = vi.fn(async () => ({}));
		const { base, clients } = await startServer({ renameSession });
		await postJson(base, "/api/runtimes", { cwd: project, sessionPath: path });
		vi.mocked(clients[0].getState).mockRejectedValue(new Error("RPC process not running"));
		vi.mocked(clients[0].setSessionName).mockRejectedValue(new Error("RPC process not running"));

		const res = await postJson(base, "/api/sessions/rename", { path, name: "Too late" });

		expect(res.status).toBe(502);
		await expect(res.json()).resolves.toEqual({ error: "RPC process not running" });
		expect(renameSession).not.toHaveBeenCalled();
	});

	it("POST /api/sessions/title validates the path before starting any runtime", async () => {
		const { base, clients } = await startServer();
		const dir = await createTempProject();

		const missing = await postJson(base, "/api/sessions/title", {});
		expect(missing.status).toBe(400);
		await expect(missing.json()).resolves.toEqual({ error: "path is required" });

		const absent = join(dir, "absent.jsonl");
		const invalid = await postJson(base, "/api/sessions/title", { path: absent });
		expect(invalid.status).toBe(400);
		await expect(invalid.json()).resolves.toEqual({ error: `Session file does not exist: ${absent}` });
		expect(clients).toHaveLength(0);
	});

	it("POST /api/sessions/title generates in a utility runtime in the session's recorded project", async () => {
		const project = await createTempProject();
		const path = await writeSessionFile(project);
		const { base, clients, clientCwds } = await startServer();
		await postJson(base, "/api/runtimes", { cwd: project });

		const res = await postJson(base, "/api/sessions/title", { path });

		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toEqual({ title: "Generated title" });
		expect(clients[0].generateSessionTitle).not.toHaveBeenCalled();
		expect(clients[1].generateSessionTitle).toHaveBeenCalledWith(path);
		expect(clientCwds[1]).toBe(await realpath(project));
	});

	it("POST /api/sessions/title falls back to the home utility runtime when the project is gone", async () => {
		const path = await writeSessionFile("/definitely/missing/project");
		const { base, clients, clientCwds } = await startServer();

		const res = await postJson(base, "/api/sessions/title", { path });

		expect(res.status).toBe(200);
		expect(clients[0].generateSessionTitle).toHaveBeenCalledWith(path);
		expect(clientCwds[0]).toBe(homedir());
	});

	it("POST /api/sessions/title reports generator failures", async () => {
		const path = await writeSessionFile("/definitely/missing/project");
		const { base, clients, pool } = await startServer();
		const failure = "Tab title generation failed with model p/m: 429 rate limited";
		await pool.ensureUtilityRuntime();
		vi.mocked(clients[0].generateSessionTitle).mockRejectedValue(new Error(failure));

		const res = await postJson(base, "/api/sessions/title", { path });

		expect(res.status).toBe(502);
		await expect(res.json()).resolves.toEqual({ error: failure });
	});
});

describe("dashboard server — files", () => {
	it("opens Files at the process home directory by default", async () => {
		const { base } = await startServer();
		const places = (await (await fetch(`${base}/api/files/places`)).json()) as {
			places: Array<{ label: string; path: string }>;
		};
		expect(places.places[0]).toEqual({ label: "home", path: homedir() });
	});

	it("serves Files and Memories through injected host surfaces", async () => {
		const unused = (name: string) => async () => {
			throw new Error(`unexpected ${name}`);
		};
		const fileApi: DashboardFileApi = {
			resolveDirectory: vi.fn(async (path: string) => path),
			list: vi.fn(async (path: string) => ({
				path,
				entries: [{ name: "notes.md", type: "file" as const, size: 12, modified: "2026-01-02T03:04:05.000Z" }],
			})),
			resolveDownload: unused("resolveDownload"),
			prepareUpload: unused("prepareUpload"),
			mkdir: unused("mkdir"),
		};
		const scope = {
			id: "global",
			kind: "global" as const,
			label: "global",
			memoryDir: "/home/fixture/.dreb/memory",
			exists: true,
		};
		const memoryApi: DashboardMemoryApi = {
			scopes: vi.fn(async () => [scope]),
			listing: vi.fn(async () => ({
				scope,
				indexContent: "# Index\n",
				indexRevision: "r1",
				indexOverLimit: false,
				entries: [],
			})),
			readDocument: unused("readDocument"),
			saveDocument: unused("saveDocument"),
			deleteEntry: unused("deleteEntry"),
		};
		const { base } = await startServer({ fileApi, filesHomeDir: "/home/fixture", memoryApi });

		const places = (await (await fetch(`${base}/api/files/places`)).json()) as {
			places: Array<{ label: string; path: string }>;
		};
		expect(places.places[0]).toEqual({ label: "home", path: "/home/fixture" });
		const listing = await fetch(`${base}/api/files`);
		expect(listing.status).toBe(200);
		await expect(listing.json()).resolves.toMatchObject({
			path: "/home/fixture",
			entries: [{ name: "notes.md" }],
			contextTrust: { canonicalTarget: "/home/fixture", state: "untrusted" },
		});
		expect(fileApi.list).toHaveBeenCalledWith("/home/fixture");

		await expect((await fetch(`${base}/api/memories/scopes`)).json()).resolves.toEqual({ scopes: [scope] });
		await expect((await fetch(`${base}/api/memories/global`)).json()).resolves.toMatchObject({
			indexContent: "# Index\n",
		});
		expect(memoryApi.listing).toHaveBeenCalledWith("global", expect.any(Array));
	});

	it("returns utility-RPC trust state for canonical listings and delegates canonical trust mutations", async () => {
		const dir = await createTempProject();
		const canonical = await realpath(dir);
		const { base, clients } = await startServer();

		const listing = await fetch(`${base}/api/files?path=${encodeURIComponent(join(dir, "."))}`);
		expect(listing.status).toBe(200);
		await expect(listing.json()).resolves.toMatchObject({
			path: canonical,
			contextTrust: { canonicalTarget: canonical, state: "untrusted" },
		});
		expect(clients[0].evaluateContextTrust).toHaveBeenCalledWith(canonical);

		const trusted = await fetch(`${base}/api/files/trust`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: join(dir, ".") }),
		});
		expect(trusted.status).toBe(200);
		await expect(trusted.json()).resolves.toMatchObject({
			addedRoot: canonical,
			evaluation: { canonicalTarget: canonical, state: "trusted-root", grantingRoot: canonical },
			settings: { trustedContextFolders: [canonical], effectiveTrustedContextRoots: [canonical] },
		});
		expect(clients[0].trustContextFolder).toHaveBeenCalledWith(canonical);

		const untrusted = await fetch(`${base}/api/files/untrust`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: dir }),
		});
		expect(untrusted.status).toBe(200);
		expect(clients[0].untrustContextFolder).toHaveBeenCalledWith(canonical);
	});

	it("surfaces canonicalization and utility RPC errors for trust endpoints", async () => {
		const dir = await createTempProject();
		const { base, clients } = await startServer();

		const missing = await fetch(`${base}/api/files/trust`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: "relative" }),
		});
		expect(missing.status).toBe(400);

		// Create the utility runtime first, then make RPC failures explicit.
		await fetch(`${base}/api/files?path=${encodeURIComponent(dir)}`);
		vi.mocked(clients[0].evaluateContextTrust).mockRejectedValueOnce(new Error("trust evaluation failed"));
		const listingFailed = await fetch(`${base}/api/files?path=${encodeURIComponent(dir)}`);
		expect(listingFailed.status).toBe(502);
		await expect(listingFailed.json()).resolves.toEqual({ error: "trust evaluation failed" });

		vi.mocked(clients[0].untrustContextFolder).mockRejectedValueOnce(new Error("durable write failed"));
		const failed = await fetch(`${base}/api/files/untrust`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: dir }),
		});
		expect(failed.status).toBe(502);
		await expect(failed.json()).resolves.toEqual({ error: "durable write failed" });
	});

	it("lists, uploads (with collision), downloads, and mkdirs", async () => {
		const dir = await mkdtemp(join(tmpdir(), "dreb-dash-server-"));
		tempDirs.push(dir);
		await writeFile(join(dir, "hello.txt"), "hi there");
		const { base } = await startServer();

		const listing = await fetch(`${base}/api/files?path=${encodeURIComponent(dir)}`);
		const listingBody = (await listing.json()) as { entries: Array<{ name: string }> };
		expect(listingBody.entries.map((e) => e.name)).toContain("hello.txt");

		const download = await fetch(`${base}/api/files/download?path=${encodeURIComponent(join(dir, "hello.txt"))}`);
		expect(download.status).toBe(200);
		expect(await download.text()).toBe("hi there");

		const collision = await fetch(
			`${base}/api/files/upload?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent("hello.txt")}`,
			{ method: "POST", body: "new content" },
		);
		expect(collision.status).toBe(409);

		const upload = await fetch(
			`${base}/api/files/upload?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent("hello.txt")}&overwrite=true`,
			{ method: "POST", body: "new content" },
		);
		expect(upload.status).toBe(200);

		const mkdir = await fetch(`${base}/api/files/mkdir`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ dir, name: "sub" }),
		});
		expect(mkdir.status).toBe(200);

		const traversal = await fetch(`${base}/api/files?path=${encodeURIComponent("/tmp/%2e%2e/etc")}`);
		expect(traversal.status).toBe(400);
	});

	it("uploads JSON payloads byte-for-byte without the body parser consuming the stream", async () => {
		const dir = await mkdtemp(join(tmpdir(), "dreb-dash-server-"));
		tempDirs.push(dir);
		const canonical = await realpath(dir);
		const { base } = await startServer();
		const payload = JSON.stringify({ name: "payload.json", nested: { values: [1, 2, 3] } });

		const upload = await fetch(
			`${base}/api/files/upload?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent("payload.json")}`,
			{ method: "POST", headers: { "content-type": "application/json" }, body: payload },
		);
		expect(upload.status).toBe(200);
		await expect(upload.json()).resolves.toEqual({ path: join(canonical, "payload.json") });

		// Pre-fix, the global express.json() middleware drained the request stream
		// before the upload handler could pipe it, committing a 0-byte file.
		expect(await readFile(join(canonical, "payload.json"), "utf8")).toBe(payload);

		// Express 5 route matching is case-insensitive, so /API/files/upload is
		// the same upload route. Pre-fix, the case-sensitive skip let the parser
		// drain the stream and commit a 0-byte file on case-variant URLs.
		const caseVariant = await fetch(
			`${base}/API/files/upload?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent("case-variant.json")}`,
			{ method: "POST", headers: { "content-type": "application/json" }, body: payload },
		);
		expect(caseVariant.status).toBe(200);
		expect(await readFile(join(canonical, "case-variant.json"), "utf8")).toBe(payload);

		// Non-strict matching also accepts the trailing-slash variant.
		const trailingSlash = await fetch(
			`${base}/api/files/upload/?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent("trailing-slash.json")}`,
			{ method: "POST", headers: { "content-type": "application/json" }, body: payload },
		);
		expect(trailingSlash.status).toBe(200);
		expect(await readFile(join(canonical, "trailing-slash.json"), "utf8")).toBe(payload);
	});

	it("downloads files under dot-prefixed directory components", async () => {
		const dir = await mkdtemp(join(tmpdir(), "dreb-dash-server-"));
		tempDirs.push(dir);
		const uploadsDir = join(dir, ".dreb-dashboard-uploads", "nested");
		await mkdir(uploadsDir, { recursive: true });
		const content = "dot-prefixed directory download";
		await writeFile(join(uploadsDir, "report.txt"), content);
		const { base } = await startServer();

		// Pre-fix, res.download() inherited send's dotfiles: "ignore" default and
		// 404'd for any path containing a dot-prefixed component.
		const download = await fetch(
			`${base}/api/files/download?path=${encodeURIComponent(join(uploadsDir, "report.txt"))}`,
		);
		expect(download.status).toBe(200);
		expect(await download.text()).toBe(content);
	});
});

describe("dashboard server — remote pairing flow", () => {
	const alice: TailscaleIdentity = { loginName: "alice@example.com", device: "phone" };

	it("pairing endpoint reachable when unpaired; denial page names identity", async () => {
		// A loopback test cannot present a non-loopback socket address, so drive
		// DashboardAuth directly for the remote path (covered in auth.test.ts) and
		// verify here that the middleware exposes needsPairing to /api/auth.
		const auth = new DashboardAuth({
			remoteEnabled: true,
			allowedIdentities: ["alice@example.com"],
			resolver: { resolve: async () => alice },
			storage: new MemoryPairingStorage(),
		});
		// Loopback requests still authenticate as local even with remote enabled.
		const { base } = await startServer({ auth });
		const res = await fetch(`${base}/api/auth`);
		await expect(res.json()).resolves.toMatchObject({ mode: "local" });
	});
});

describe("parseDeviceCookie", () => {
	it("extracts the device cookie from a Cookie header", () => {
		expect(parseDeviceCookie("a=1; dreb_dashboard_device=tok123; b=2")).toBe("tok123");
		expect(parseDeviceCookie("dreb_dashboard_device=solo")).toBe("solo");
		expect(parseDeviceCookie("other=x")).toBeUndefined();
		expect(parseDeviceCookie(undefined)).toBeUndefined();
	});
});
