/**
 * Dashboard HTTP server — Express app wiring auth, the runtime pool, the SSE
 * hub, and the file API into the REST surface the browser client consumes.
 *
 * Bind address discipline: local mode binds 127.0.0.1 only. The
 * caller decides the bind address; `createDashboardServer` never listens by
 * itself. Remote mode still passes every request through DashboardAuth.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { checkSessionFile, getAgentDir, SessionManager } from "@dreb/coding-agent";
import type { NextFunction, Request, Response } from "express";
import express from "express";
import type {
	ActiveRuntimeSnapshotDto,
	AuthStatusDto,
	ClientConnectionDiagnosticDto,
	DashboardResyncDto,
	FleetDto,
	ImageAttachmentDto,
	PairingCodeDto,
	RuntimeHydrationDto,
	SessionInfoDto,
	SessionInventoryDto,
} from "../shared/protocol.js";
import {
	MAX_CLIENT_DIAGNOSTIC_BYTES,
	MAX_PROMPT_BODY_BYTES,
	MAX_SESSION_PREVIEW_CHARACTERS,
} from "../shared/protocol.js";
import type { AuthDecision, DashboardAuth } from "./auth.js";
import { AutomationBusy, AutomationInput, AutomationNotFound, AutomationRuns } from "./automation-runs.js";
import {
	DASHBOARD_IMAGE_ID_PATTERN,
	DashboardImageNotFoundError,
	DashboardImagePreviewError,
	type DashboardImageScope,
	DashboardImageService,
} from "./dashboard-images.js";
import { EventHub, formatHeartbeatFrame, type SseWriteMetadata } from "./event-hub.js";
import { defaultPlaces, FileApi, resolveExistingDirectory } from "./files.js";
import { ImagePreviewWorker } from "./image-preview.js";
import { MemoryApi } from "./memories.js";
import type { DashboardRuntimeSnapshot, RuntimeHandle, RuntimePool } from "./runtime-pool.js";
import { readSubagentMessages, SubagentSessionLogNotFoundError } from "./subagent-log.js";

export type DashboardServerApp = express.Express & {
	/** Close dashboard-owned services. Safe to call more than once during shutdown. */
	closeDashboard(): Promise<void>;
};

export interface DashboardSessionInfoSource {
	path: string;
	id: string;
	cwd: string;
	name?: string;
	created: Date;
	modified: Date;
	messageCount: number;
	firstMessage: string;
}

export interface DashboardServerOptions {
	auth: DashboardAuth;
	pool: RuntimePool;
	automationHistoryFile?: string;
	automationSessionDir?: string;
	/** Directory of built client assets; omit to skip static serving (tests). */
	staticDir?: string;
	/** Session listing (cross-project) — injected so tests can stub it. */
	listAllSessions: () => Promise<DashboardSessionInfoSource[]>;
	deleteSession: (path: string) => Promise<unknown>;
	/** Rename a session file that no live runtime holds; rejects with the reason on failure. */
	renameSession: (path: string, name: string) => Promise<unknown>;
	logger?: (line: string) => void;
	/** Build version of the running server process (for the settings footer / stale-server detection). */
	serverVersion?: string;
	/** Restart hook — when set, POST /api/server/restart invokes it (typically process exit for a supervisor to respawn). */
	onRestart?: () => void;
	/** Injectable only to make SSE limits deterministic in integration tests. */
	eventHub?: EventHub;
	/** Injectable bounded image repository/preview service for deterministic tests and lifecycle ownership. */
	imageService?: DashboardImageService;
	/** Named heartbeat interval; defaults to 25 seconds. */
	heartbeatIntervalMs?: number;
	/** Test-only override for the global dreb memory home directory. */
	memoryHomeDir?: string;
	/**
	 * Test-only override for resolving a historical session's recorded project directory
	 * (`cwdAvailable` / `resolvedCwd`). Rejecting means the directory is unavailable.
	 * Defaults to the real filesystem check; the README screenshot harness injects it so
	 * fictional fixture project paths resolve without touching the host filesystem.
	 */
	resolveSessionDirectory?: (cwd: string) => Promise<string>;
	/**
	 * Test-only replacement for the host Files API (listings, downloads, uploads, new folders).
	 * Defaults to the real host filesystem; the README screenshot harness injects a fictional tree.
	 */
	fileApi?: DashboardFileApi;
	/**
	 * Test-only override for the home directory the Files screen opens at and offers as a place.
	 * Defaults to the server process's home directory.
	 */
	filesHomeDir?: string;
	/**
	 * Test-only replacement for the dreb memory API, taking precedence over `memoryHomeDir`.
	 * Defaults to the real API; the README screenshot harness injects fictional memory scopes.
	 */
	memoryApi?: DashboardMemoryApi;
}

/** The Files API surface the server uses: a {@link FileApi} or a test replacement. */
export type DashboardFileApi = Pick<FileApi, keyof FileApi>;
/** The memory API surface the server uses: a {@link MemoryApi} or a test replacement. */
export type DashboardMemoryApi = Pick<MemoryApi, keyof MemoryApi>;

const DEVICE_COOKIE = "dreb_dashboard_device";
export const MAX_SSE_BUFFERED_BYTES = 4 * 1024 * 1024;

/**
 * The dashboard API namespace, decided the same way Express 5 matches routes:
 * case-insensitively, at a `/api` segment boundary. A case-sensitive check here
 * would let a case-variant URL (for example `/API/sessions`) past the auth
 * middleware's SPA-shell exception and straight into a protected handler.
 */
const API_PATH_PATTERN = /^\/api(?:\/|$)/i;
/** The SSE endpoint, matched with the same case-insensitivity as the API boundary. */
const SSE_EVENTS_PATH_PATTERN = /^\/api\/events$/i;
export const CLIENT_DIAGNOSTIC_RATE_LIMIT_MS = 30_000;
const CLIENT_DIAGNOSTIC_CONNECTION_TTL_MS = 10 * 60_000;

function boundedSessionPreview(text: string): string {
	let preview = "";
	let characters = 0;
	for (const character of text) {
		if (characters === MAX_SESSION_PREVIEW_CHARACTERS) break;
		preview += character;
		characters++;
	}
	return preview;
}

interface SessionInfoProjectionSource extends Omit<DashboardSessionInfoSource, "created" | "modified"> {
	created: Date | string;
	modified: Date | string;
}

function toIsoString(value: Date | string): string {
	return value instanceof Date ? value.toISOString() : value;
}

async function toSessionInfoDto(
	session: SessionInfoProjectionSource,
	resolveDirectory: (cwd: string) => Promise<string>,
): Promise<SessionInfoDto> {
	let resolvedCwd: string | undefined;
	try {
		resolvedCwd = await resolveDirectory(session.cwd);
	} catch {
		// Historical metadata remains useful even when its directory disappeared.
	}
	return {
		path: session.path,
		id: session.id,
		cwd: session.cwd,
		cwdAvailable: resolvedCwd !== undefined,
		...(resolvedCwd ? { resolvedCwd } : {}),
		name: session.name,
		created: toIsoString(session.created),
		modified: toIsoString(session.modified),
		messageCount: session.messageCount,
		firstMessage: boundedSessionPreview(session.firstMessage),
	};
}

function isClientDiagnostic(value: unknown): value is ClientConnectionDiagnosticDto {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const body = value as Record<string, unknown>;
	const allowed = new Set([
		"connectionId",
		"state",
		"previousState",
		"attempt",
		"delayMs",
		"visibility",
		"lastAppliedSeq",
		"heartbeatAgeMs",
		"eventCount",
		"eventRatePerMinute",
		"processingLagTotalMs",
		"processingLagMaxMs",
	]);
	if (Object.keys(body).some((key) => !allowed.has(key))) return false;
	const states = new Set(["connecting", "connected", "retrying", "resyncing", "disconnected", "auth_failed"]);
	const nonNegativeNumber = (item: unknown) => typeof item === "number" && Number.isFinite(item) && item >= 0;
	const nonNegativeInteger = (item: unknown) => typeof item === "number" && Number.isSafeInteger(item) && item >= 0;
	return (
		typeof body.connectionId === "string" &&
		/^[0-9a-f-]{36}$/i.test(body.connectionId) &&
		typeof body.state === "string" &&
		states.has(body.state) &&
		(body.previousState === undefined ||
			(typeof body.previousState === "string" && states.has(body.previousState))) &&
		nonNegativeInteger(body.attempt) &&
		nonNegativeNumber(body.eventCount) &&
		nonNegativeNumber(body.eventRatePerMinute) &&
		nonNegativeNumber(body.processingLagTotalMs) &&
		nonNegativeNumber(body.processingLagMaxMs) &&
		(body.delayMs === undefined || nonNegativeNumber(body.delayMs)) &&
		(body.lastAppliedSeq === undefined || nonNegativeInteger(body.lastAppliedSeq)) &&
		(body.heartbeatAgeMs === undefined || nonNegativeNumber(body.heartbeatAgeMs)) &&
		(body.visibility === "visible" || body.visibility === "hidden")
	);
}

/** Parse the device cookie from a Cookie header. */
export function parseDeviceCookie(cookieHeader: string | undefined): string | undefined {
	if (!cookieHeader) return undefined;
	for (const part of cookieHeader.split(";")) {
		const eq = part.indexOf("=");
		if (eq === -1) continue;
		if (part.slice(0, eq).trim() === DEVICE_COOKIE) return part.slice(eq + 1).trim();
	}
	return undefined;
}

interface AuthedRequest extends Request {
	authDecision?: AuthDecision;
	/** Per-SSE-request opaque diagnostic correlation id. */
	sseConnectionId?: string;
}

export function createDashboardServer(options: DashboardServerOptions): DashboardServerApp {
	const { auth, pool } = options;
	const serverStartedAt = new Date().toISOString();
	const diagnosticConnections = new Map<string, { issuedAt: number; lastAt?: number }>();
	const log = options.logger ?? ((line: string) => console.log(`[dashboard] ${line}`));
	const files: DashboardFileApi =
		options.fileApi ?? new FileApi((op, path, detail) => log(`file ${op}: ${path}${detail ? ` (${detail})` : ""}`));
	const filesHomeDir = (): string => options.filesHomeDir ?? homedir();
	const memories: DashboardMemoryApi =
		options.memoryApi ??
		new MemoryApi(options.memoryHomeDir ?? homedir(), (op, scopeId, detail) =>
			log(`memory ${op}: ${scopeId}${detail ? ` (${detail})` : ""}`),
		);
	const runs = new AutomationRuns({
		historyFile: options.automationHistoryFile,
		warn: (message) => log(`automation history: ${message}`),
		start: (cwd, role, spec, who) =>
			pool.startAutomationChild(
				cwd,
				role,
				spec,
				options.automationSessionDir ?? join(getAgentDir(), "automation", "sessions"),
				who,
			),
	});
	const hub = options.eventHub ?? new EventHub();
	const images = options.imageService ?? new DashboardImageService(new ImagePreviewWorker());
	hub.setEventProjector((key, event) => (key ? images.projectEvent(event, { runtimeKey: key }) : event));
	pool.onEvent((key, event, eventOwner) => {
		if (event.type === "dashboard_snapshot_barrier" && typeof event.snapshotId === "string") {
			// This RPC marker has no browser frame: its synchronous sequence capture
			// orders the HTTP snapshot before all later EventHub publications.
			pool.recordDashboardBarrier(key, event.snapshotId, hub.currentSequence);
			return;
		}
		hub.publish(key, event, eventOwner);
		if (event.type === "runtime_removed") images.removeRuntime(key);
	});
	pool.onFleetSnapshot((event) => hub.publish("", { ...event }));

	const app = express() as DashboardServerApp;
	let closePromise: Promise<void> | undefined;
	app.closeDashboard = () => {
		closePromise ??= Promise.all([images.close(), runs.close()]).then(() => {});
		return closePromise;
	};
	app.disable("x-powered-by");

	// -- auth middleware (every route, fail-closed) ---------------------------
	app.use((req: AuthedRequest, res: Response, next: NextFunction) => {
		if (SSE_EVENTS_PATH_PATTERN.test(req.path)) req.sseConnectionId = randomUUID();
		auth
			.authenticate({
				remoteAddress: req.socket.remoteAddress,
				hostHeader: req.headers.host,
				originHeader: req.headers.origin,
				deviceToken: parseDeviceCookie(req.headers.cookie),
			})
			.then((decision) => {
				req.authDecision = decision;
				if (decision.allowed) return next();
				const canRenderAuthScreen = decision.needsPairing || Boolean(decision.identity);
				if (canRenderAuthScreen) {
					// The auth/pairing endpoints must be reachable by allowed-but-unpaired
					// identities, and /api/auth must also be reachable by rejected
					// Tailscale identities so the SPA denial screen can name them. These
					// exceptions stay exact-match on purpose: the middleware's own denial
					// response below carries the same fields, so a case variant of either
					// path still reaches the pairing/denial screen without widening the
					// unauthenticated surface.
					if (req.path === "/api/auth" || (decision.needsPairing && req.path === "/api/pair")) return next();
					// Let the SPA shell + static assets load so the client-side pairing or
					// denial screen can render. No data exposure: every /api/* data route
					// below stays fail-closed — only non-API GETs (the app shell) are allowed.
					// The boundary must be matched case-insensitively because Express 5 matches
					// the API routes case-insensitively: a case-sensitive check here let a URL
					// like /API/files/download reach a protected handler despite the denial.
					if (req.method === "GET" && !API_PATH_PATTERN.test(req.path)) return next();
				}
				if (req.sseConnectionId) {
					log(
						`sse ${JSON.stringify({
							connectionId: req.sseConnectionId,
							kind: "auth_denial",
							method: req.method,
							path: req.path,
							status: decision.status,
						})}`,
					);
				} else {
					log(`denied ${req.method} ${req.path}: ${decision.reason}`);
				}
				res.status(decision.status).json({
					error: decision.reason,
					needsPairing: decision.needsPairing ?? false,
					identity: decision.identity?.loginName,
				});
			})
			.catch((err) => {
				// authenticate() already catches internally; this is belt-and-suspenders.
				log(`auth middleware error — denying: ${err instanceof Error ? err.message : String(err)}`);
				res.status(500).json({ error: "Auth subsystem error — denied" });
			});
	});

	// Authenticate before consuming request bodies. Diagnostics have their own
	// small parser limit; the larger limit exists only for prompt image payloads.
	app.use("/api/events/diagnostic", express.json({ limit: MAX_CLIENT_DIAGNOSTIC_BYTES }));
	const jsonBodyParser = express.json({ limit: MAX_PROMPT_BODY_BYTES });
	app.use((req: Request, res: Response, next: NextFunction) => {
		// /api/files/upload pipes the raw request stream into the destination
		// file, so the parser must not run first — it would drain the stream
		// and the upload would commit 0 bytes. Express 5 matching is
		// case-insensitive and non-strict, so the route also accepts
		// case-variant and trailing-slash URLs; the skip must cover all of them.
		const uploadPath = req.path.toLowerCase();
		if (uploadPath === "/api/files/upload" || uploadPath === "/api/files/upload/") return next();
		jsonBodyParser(req, res, next);
	});
	app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
		if ((err as { type?: string }).type === "entity.too.large") {
			res.status(413).json({ error: "Request body is too large" });
			return;
		}
		next(err);
	});

	// -- auth/pairing ----------------------------------------------------------
	app.get("/api/auth", (req: AuthedRequest, res) => {
		const decision = req.authDecision!;
		if (decision.allowed && decision.mode === "local") {
			const status: AuthStatusDto = { mode: "local" };
			res.json({ ...status, needsPairing: false });
			return;
		}
		if (decision.allowed) {
			auth
				.claimPairingExpiryStatus(decision.pairing.id)
				.then((expiry) => {
					const status: AuthStatusDto = {
						mode: "remote",
						identity: decision.identity.loginName,
						device: decision.identity.device,
						...(expiry.warning ? { pairingExpiryWarning: expiry.warning } : {}),
						...(expiry.nextCheckAt ? { pairingExpiryCheckAt: expiry.nextCheckAt } : {}),
					};
					res.json({ ...status, needsPairing: false });
				})
				.catch((err) => {
					log(`pairing expiry status failed: ${err instanceof Error ? err.message : String(err)}`);
					res.status(500).json({ error: "Auth subsystem error — denied", needsPairing: false });
				});
			return;
		}
		res.status(decision.status).json({
			error: decision.reason,
			needsPairing: decision.needsPairing ?? false,
			identity: decision.identity?.loginName,
		});
	});

	app.get("/api/pairing-code", (req: AuthedRequest, res) => {
		const decision = req.authDecision!;
		if (!decision.allowed || decision.mode !== "local") {
			res.status(403).json({ error: "Pairing code is only available from the host machine" });
			return;
		}
		if (!auth.isRemoteEnabled) {
			const body: PairingCodeDto = { enabled: false };
			res.json(body);
			return;
		}
		const body: PairingCodeDto = { enabled: true, ...auth.currentPairingCode() };
		res.json(body);
	});

	app.post("/api/pair", (req: AuthedRequest, res) => {
		const pin = typeof req.body?.pin === "string" ? req.body.pin : "";
		auth
			.pair(
				{
					remoteAddress: req.socket.remoteAddress,
					hostHeader: req.headers.host,
					originHeader: req.headers.origin,
					deviceToken: undefined,
				},
				pin,
			)
			.then(({ token, device }) => {
				log(`paired device ${device.id} (${device.identity})`);
				res.cookie(DEVICE_COOKIE, token, {
					httpOnly: true,
					sameSite: "strict",
					secure: false, // Tailscale already encrypts; the dashboard serves plain HTTP on the tailnet.
					expires: new Date(device.expiresAt),
				}).json({ device });
			})
			.catch((err) => {
				const status = typeof err?.status === "number" ? err.status : 500;
				log(`pairing failed: ${err instanceof Error ? err.message : String(err)}`);
				res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
			});
	});

	app.get("/api/pairing-settings", (_req, res) => {
		auth
			.getPairingSettings()
			.then((settings) => res.json(settings))
			.catch((err) => res.status(500).json({ error: String(err?.message ?? err) }));
	});

	app.put("/api/pairing-settings", (req, res) => {
		const pairingTtlDays = req.body?.pairingTtlDays;
		if (typeof pairingTtlDays !== "number") {
			res.status(400).json({ error: "pairingTtlDays must be a number" });
			return;
		}
		auth
			.setPairingSettings(pairingTtlDays)
			.then((settings) => res.json(settings))
			.catch((err) => {
				const status = typeof err?.status === "number" ? err.status : 500;
				res.status(status).json({ error: String(err?.message ?? err) });
			});
	});

	app.get("/api/devices", (_req, res) => {
		auth
			.listDevices()
			.then((devices) => res.json({ devices }))
			.catch((err) => res.status(500).json({ error: String(err?.message ?? err) }));
	});

	app.delete("/api/devices/:id", (req, res) => {
		auth
			.unpair(req.params.id)
			.then((removed) => {
				if (!removed) {
					res.status(404).json({ error: `No paired device with id ${String(req.params.id)}` });
					return;
				}
				log(`unpaired device ${String(req.params.id)}`);
				res.json({ ok: true });
			})
			.catch((err) => res.status(500).json({ error: String(err?.message ?? err) }));
	});

	// -- events (SSE) ----------------------------------------------------------
	app.get("/api/events", (req: AuthedRequest, res) => {
		const connectionId = req.sseConnectionId ?? randomUUID();
		const diagnostic = (kind: string, metadata: object = {}) =>
			log(`sse ${JSON.stringify({ connectionId, kind, ...metadata })}`);
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});

		const guardedWrite = (
			chunk: string,
			metadata: SseWriteMetadata | { kind: "handshake" | "heartbeat" | "connection" },
		): boolean => {
			if (res.destroyed || res.writableEnded) {
				diagnostic("write_closed", { writeKind: metadata.kind });
				return false;
			}
			const accepted = res.write(chunk);
			const details = {
				writeKind: metadata.kind,
				...("seq" in metadata
					? { seq: metadata.seq, type: metadata.type, frameBytes: metadata.frameBytes, reason: metadata.reason }
					: {}),
				writableLength: res.writableLength,
			};
			diagnostic("write", details);
			if (!accepted && res.writableLength > MAX_SSE_BUFFERED_BYTES) {
				diagnostic("backpressure", details);
				res.destroy();
				return false;
			}
			return true;
		};

		const lastIdRaw = req.headers["last-event-id"] ?? req.query.lastEventId;
		const lastEventId =
			typeof lastIdRaw === "string" && /^\d+$/.test(lastIdRaw) ? Number.parseInt(lastIdRaw, 10) : undefined;
		diagnostic("connect", { cursor: lastEventId });
		if (!guardedWrite(":ok\n\n", { kind: "handshake" })) return;
		// Unnumbered connection metadata lets a browser correlate optional,
		// payload-free diagnostics without mutating its application SSE cursor.
		const issuedAt = Date.now();
		for (const [id, record] of diagnosticConnections) {
			if (issuedAt - record.issuedAt > CLIENT_DIAGNOSTIC_CONNECTION_TTL_MS) diagnosticConnections.delete(id);
		}
		diagnosticConnections.set(connectionId, { issuedAt });
		if (!guardedWrite(`event: connection\ndata: ${JSON.stringify({ connectionId })}\n\n`, { kind: "connection" }))
			return;
		let detach = () => {};
		let keepAlive: ReturnType<typeof setInterval> | undefined;
		const stop = () => {
			if (keepAlive) clearInterval(keepAlive);
			detach();
		};
		let usable = true;
		detach = hub.attach(
			{
				owner: owner(req),
				write: (chunk, metadata) => {
					if (!metadata) return false;
					usable = guardedWrite(chunk, metadata);
					return usable;
				},
			},
			lastEventId,
			(replay) => diagnostic(replay.kind, replay),
		);
		// A rejected/destroyed replay must not leave a timer or live client behind.
		if (!usable) return;
		// Named heartbeats are visible to EventSource but have no id, so they do
		// not alter the application cursor or consume replay history.
		keepAlive = setInterval(() => {
			if (!guardedWrite(formatHeartbeatFrame(), { kind: "heartbeat" })) stop();
		}, options.heartbeatIntervalMs ?? 25_000);
		req.on("close", () => {
			diagnostic("close", { writableLength: res.writableLength });
			stop();
		});
	});

	// -- optional client stream diagnostics -----------------------------------
	app.post("/api/events/diagnostic", (req, res) => {
		const declaredLength = Number(req.headers["content-length"] ?? 0);
		const encodedBytes = Buffer.byteLength(JSON.stringify(req.body ?? null));
		if (declaredLength > MAX_CLIENT_DIAGNOSTIC_BYTES || encodedBytes > MAX_CLIENT_DIAGNOSTIC_BYTES) {
			res.status(413).json({ error: "Diagnostic summary exceeds the 4 KiB limit" });
			return;
		}
		if (!isClientDiagnostic(req.body)) {
			res.status(400).json({ error: "Invalid diagnostic summary" });
			return;
		}
		const now = Date.now();
		for (const [id, record] of diagnosticConnections) {
			if (now - record.issuedAt > CLIENT_DIAGNOSTIC_CONNECTION_TTL_MS) diagnosticConnections.delete(id);
		}
		const record = diagnosticConnections.get(req.body.connectionId);
		if (!record) {
			res.status(400).json({ error: "Unknown or expired SSE connection" });
			return;
		}
		if (record.lastAt !== undefined && now - record.lastAt < CLIENT_DIAGNOSTIC_RATE_LIMIT_MS) {
			res.status(429).json({ error: "Diagnostic summary rate limited" });
			return;
		}
		record.lastAt = now;
		// Never log the request body wholesale. The schema is intentionally only
		// connection metadata, and this explicit projection prevents future fields
		// from accidentally turning diagnostics into a payload side-channel.
		log(
			`sse ${JSON.stringify({
				connectionId: req.body.connectionId,
				kind: "client_diagnostic",
				state: req.body.state,
				previousState: req.body.previousState,
				attempt: req.body.attempt,
				delayMs: req.body.delayMs,
				visibility: req.body.visibility,
				lastAppliedSeq: req.body.lastAppliedSeq,
				heartbeatAgeMs: req.body.heartbeatAgeMs,
				eventCount: req.body.eventCount,
				eventRatePerMinute: req.body.eventRatePerMinute,
				processingLagTotalMs: req.body.processingLagTotalMs,
				processingLagMaxMs: req.body.processingLagMaxMs,
			})}`,
		);
		res.json({ ok: true });
	});

	// -- fleet -----------------------------------------------------------------
	const resolveSessionDirectory = options.resolveSessionDirectory ?? resolveExistingDirectory;
	const projectSessionInfo = (session: SessionInfoProjectionSource): Promise<SessionInfoDto> =>
		toSessionInfoDto(session, resolveSessionDirectory);
	const listDiskSessions = async (): Promise<SessionInfoDto[]> =>
		Promise.all((await options.listAllSessions()).map(projectSessionInfo));

	const currentCwdInventory = async (): Promise<string[]> => [
		...pool.list().map((handle) => handle.cwd),
		...(await listDiskSessions()).flatMap((session) => (session.resolvedCwd ? [session.resolvedCwd] : [])),
	];

	const handleMemoryError = (res: Response, err: unknown): void => {
		const status =
			typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : 500;
		res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
	};

	app.get("/api/memories/scopes", (_req, res) => {
		currentCwdInventory()
			.then((inventory) => memories.scopes(inventory))
			.then((scopes) => res.json({ scopes }))
			.catch((err) => handleMemoryError(res, err));
	});

	app.get("/api/memories/:scopeId", (req, res) => {
		currentCwdInventory()
			.then((inventory) => memories.listing(req.params.scopeId, inventory))
			.then((listing) => res.json(listing))
			.catch((err) => handleMemoryError(res, err));
	});

	app.get("/api/memories/:scopeId/documents/:file", (req, res) => {
		currentCwdInventory()
			.then((inventory) => memories.readDocument(req.params.scopeId, req.params.file, inventory))
			.then((document) => res.json(document))
			.catch((err) => handleMemoryError(res, err));
	});

	app.put("/api/memories/:scopeId/documents/:file", (req, res) => {
		currentCwdInventory()
			.then((inventory) => memories.saveDocument(req.params.scopeId, req.params.file, req.body, inventory))
			.then((result) => res.json(result))
			.catch((err) => handleMemoryError(res, err));
	});

	app.delete("/api/memories/:scopeId/entries/:file", (req, res) => {
		currentCwdInventory()
			.then((inventory) => memories.deleteEntry(req.params.scopeId, req.params.file, req.body, inventory))
			.then((result) => res.json(result))
			.catch((err) => handleMemoryError(res, err));
	});

	const getLiveFleet = async (): Promise<FleetDto> => ({
		runtimes: await Promise.all(
			pool
				.list()
				.filter((handle) => handle.automationOwner === undefined)
				.map((handle) => pool.describe(handle)),
		),
		diskSessions: [],
		diskSessionsComplete: false,
	});

	const getFleet = async (): Promise<FleetDto> => {
		const [live, diskSessions] = await Promise.all([getLiveFleet(), listDiskSessions()]);
		return { runtimes: live.runtimes, diskSessions };
	};

	/** Map the one-RPC parent snapshot consistently for recovery and drill-in hydration. */
	const toRuntimeHydration = (snapshot: DashboardRuntimeSnapshot): RuntimeHydrationDto => {
		const handle = pool.get(snapshot.key);
		return {
			...(handle?.automationOwner
				? { automationSetup: { cwd: handle.cwd, settingsRevision: handle.settingsRevision } }
				: {}),
			key: snapshot.key,
			state: snapshot.snapshot.state,
			messages: images.project(snapshot.snapshot.messages, { runtimeKey: snapshot.key }),
			backgroundAgents: snapshot.snapshot.backgroundAgents,
			pendingExtensionUiRequests: snapshot.snapshot.pendingExtensionUiRequests ?? [],
			barrierSeq: snapshot.barrierSeq,
		};
	};

	app.get("/api/fleet/live", (_req, res) => {
		getLiveFleet()
			.then((fleet) => res.json(fleet))
			.catch((err) => res.status(500).json({ error: String(err?.message ?? err) }));
	});

	app.get("/api/fleet", (_req, res) => {
		const startedAt = Date.now();
		getFleet()
			.then((fleet) => {
				// Serialize once so the diagnostic reports the exact JSON response size
				// without retaining or logging any fleet payload fields.
				const body = JSON.stringify(fleet);
				const diagnostic = {
					elapsedMs: Date.now() - startedAt,
					encodedBytes: Buffer.byteLength(body),
					runtimeCount: fleet.runtimes.length,
					diskSessionCount: fleet.diskSessions.length,
				};
				res.type("json").send(body);
				log(`fleet ${JSON.stringify(diagnostic)}`);
			})
			.catch((err) => res.status(500).json({ error: String(err?.message ?? err) }));
	});

	/** On-disk inventory only; does not query or describe live runtimes. */
	app.get("/api/sessions", (_req, res) => {
		listDiskSessions()
			.then((sessions) => {
				const body: SessionInventoryDto = { sessions };
				res.json(body);
			})
			.catch((err) => res.status(500).json({ error: String(err?.message ?? err) }));
	});

	/**
	 * Full recovery snapshot. For an active runtime, its RPC marker captures the
	 * current EventHub sequence before the response; later publications have a
	 * higher sequence. This is an ordering contract, not a timing heuristic.
	 */
	app.get("/api/resync", (req, res) => {
		(async () => {
			const activeKey = typeof req.query.key === "string" ? req.query.key : undefined;
			const activeAgentId = typeof req.query.agentId === "string" ? req.query.agentId : undefined;
			let active: DashboardResyncDto["active"];
			let barrierSeq: number;
			if (activeKey) {
				const handle = pool.get(activeKey);
				if (!handle || (handle.automationOwner && handle.automationOwner !== owner(req))) {
					const body: DashboardResyncDto = { fleet: await getFleet(), barrierSeq: hub.currentSequence };
					res.json(body);
					return;
				}
				// The disk transcript has its own sequence boundary because it is read
				// before the parent RPC snapshot. Relays between these two barriers must
				// be reapplied so a subagent delta cannot disappear during recovery.
				let preBarrierSubagent: NonNullable<ActiveRuntimeSnapshotDto["subagent"]> | undefined;
				if (activeAgentId) {
					const agents = await handle.client.listBackgroundAgents();
					const agent = agents.find((candidate) => candidate.agentId === activeAgentId);
					if (!agent) throw new Error(`No background agent ${activeAgentId} in this runtime`);
					const messages = readSubagentMessages(agent);
					preBarrierSubagent = {
						agentId: activeAgentId,
						agent,
						messages: images.project(messages, { runtimeKey: activeKey, agentId: activeAgentId }),
						barrierSeq: hub.currentSequence,
					};
				}
				const snapshot = await pool.snapshotDashboard(handle);
				barrierSeq = snapshot.barrierSeq;
				active = {
					...toRuntimeHydration(snapshot),
					...(preBarrierSubagent ? { subagent: preBarrierSubagent } : {}),
				};
			} else {
				barrierSeq = hub.currentSequence;
			}
			const body: DashboardResyncDto = { fleet: await getFleet(), ...(active ? { active } : {}), barrierSeq };
			res.json(body);
		})().catch((err) => res.status(502).json({ error: String(err?.message ?? err) }));
	});

	function owner(req: AuthedRequest): string {
		const decision = req.authDecision;
		if (!decision?.allowed) throw new Error("Not authenticated");
		return decision.mode === "remote" ? `remote:${decision.identity.loginName}` : "local";
	}
	const automationError = (res: Response, err: unknown): void => {
		if (err instanceof AutomationNotFound) res.status(404).json({ error: String(err) });
		else if (err instanceof AutomationBusy) res.status(409).json({ error: String(err) });
		else if (err instanceof AutomationInput) res.status(400).json({ error: String(err) });
		else res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
	};
	const setupDir = (who: string) =>
		join(
			options.automationSessionDir ?? join(getAgentDir(), "automation", "sessions"),
			"setups",
			createHash("sha256").update(who).digest("hex"),
		);
	const savedSetups = (who: string) => SessionManager.listAllMetadataFromDir(setupDir(who));
	const automationDir = resolve(options.automationSessionDir ?? join(getAgentDir(), "automation", "sessions"));
	const inside = (root: string, path: string) => {
		const child = relative(root, path);
		return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
	};
	function ownedSetupPath(req: AuthedRequest, path: string): SetupSource | undefined {
		const canonical = existsSync(path) ? realpathSync(path) : resolve(path);
		const root = existsSync(automationDir) ? realpathSync(automationDir) : automationDir;
		if (!inside(automationDir, resolve(path)) && !inside(root, canonical)) return undefined;
		const who = owner(req);
		const directory = setupDir(who);
		const check = checkSessionFile(canonical);
		if (!check.ok || !existsSync(directory) || !inside(realpathSync(directory), canonical)) {
			throw Object.assign(new Error("Unknown setup session"), { status: 404 });
		}
		return {
			owner: who,
			cwd: check.header.cwd,
			file: check.path,
			sessionId: check.header.id,
			hadMessages: false,
			requireFile: true,
		};
	}
	app.get("/api/automations", async (req, res) => {
		const who = owner(req);
		try {
			const [setups, diskSetups] = await Promise.all([
				Promise.all(
					pool
						.list()
						.filter((h) => h.automationOwner === who && liveSetups.has(h))
						.map((h) => pool.describe(h)),
				),
				savedSetups(who).then((sessions) => Promise.all(sessions.map(projectSessionInfo))),
			]);
			res.json({
				runs: runs.list(who),
				setups,
				diskSetups,
				runSessions: await runs.activeSessions(who),
				historyIssue: runs.historyIssue,
				saveIssue: runs.saveIssue,
			});
		} catch (err) {
			automationError(res, err);
		}
	});
	app.post("/api/automations/:id/stop", (req, res) => {
		try {
			res.json(runs.stop(owner(req), req.params.id));
		} catch (err) {
			automationError(res, err);
		}
	});
	app.patch("/api/automations/:id", (req, res) => {
		const name = typeof req.body?.name === "string" ? req.body.name : "";
		try {
			res.json(runs.rename(owner(req), req.params.id, name));
		} catch (err) {
			automationError(res, err);
		}
	});
	app.delete("/api/automations/:id", (req, res) => {
		try {
			runs.delete(owner(req), req.params.id);
			res.json({ ok: true });
		} catch (err) {
			automationError(res, err);
		}
	});
	function automationTranscript(ownerId: string, id: string, ref: string) {
		const run = runs.get(ownerId, id);
		const file =
			ref === "setup"
				? run?.setupFile
				: ref === "work"
					? run?.workFile
					: /^guard-(0|[1-9]\d*)$/.test(ref)
						? run?.guardFiles[Number(ref.slice(6))]
						: undefined;
		return file ? { file, running: run?.status === "working" || run?.status === "reviewing" } : undefined;
	}

	const automationImageScope = (id: string, ref: string, file: string): DashboardImageScope => ({
		automation: { id, ref, file },
	});

	app.get("/api/automations/:id/transcripts/:ref", async (req, res) => {
		const ownerId = owner(req);
		const { id, ref } = req.params;
		const source = automationTranscript(ownerId, id, ref);
		if (!source) {
			res.status(404).json({ error: "Unknown automation transcript" });
			return;
		}
		try {
			const { file, running } = source;
			const streamMessage = running && ref !== "setup" ? await runs.streamMessage(ownerId, id, file) : undefined;
			let messages: unknown[];
			try {
				messages = readSubagentMessages({ sessionFile: file });
			} catch (err) {
				// A new unattended session may not flush its log until its first answer completes.
				if (!running || ref === "setup" || !(err instanceof SubagentSessionLogNotFoundError)) throw err;
				messages = [];
			}
			// If this reply finished during the snapshot RPC, prefer its saved version.
			const saved =
				streamMessage &&
				messages.some((message) => {
					const entry = message as { role?: string; timestamp?: number } | null;
					return entry?.role === "assistant" && entry.timestamp === streamMessage.timestamp;
				});
			const title =
				ref === "setup" ? (await savedSetups(ownerId)).find((session) => session.path === file)?.name : undefined;
			res.json({
				messages: images.project(messages, automationImageScope(id, ref, file)),
				running: running && ref !== "setup",
				streamMessage: saved ? undefined : streamMessage,
				title,
			});
		} catch (err) {
			handleMemoryError(res, err);
		}
	});
	interface SetupSource {
		owner: string;
		cwd: string;
		file: string;
		sessionId: string;
		hadMessages: boolean;
		requireFile: boolean;
	}
	const liveSetups = new WeakMap<RuntimeHandle, SetupSource>();
	// Closed keys are ephemeral capabilities, not a second on-disk session inventory.
	const closedSetups = new Map<string, SetupSource>();
	const resumingSetups = new Set<string>();
	const maxClosedSetups = 256;
	// A closed setup stays resumable so a launched run's own setup can be reopened and edited.
	function retireClosedSetup(handle: RuntimeHandle, setup: SetupSource): void {
		setup.hadMessages ||= (handle.lastState?.messageCount ?? 0) > 0;
		setup.requireFile ||= existsSync(setup.file);
		if (closedSetups.size >= maxClosedSetups) {
			const oldest = closedSetups.keys().next();
			if (!oldest.done) closedSetups.delete(oldest.value);
		}
		closedSetups.set(handle.key, setup);
	}

	async function startSetup(who: string, cwd: string, source?: SetupSource) {
		let path: string | undefined;
		if (source) {
			const stat = lstatSync(source.file, { throwIfNoEntry: false });
			// SessionManager may not have written a fresh session yet. Never pass a missing
			// or invalid file to --session: opening it may silently create a new session.
			if (stat || source.requireFile || source.hadMessages) {
				const check = stat?.isFile() && checkSessionFile(source.file);
				if (!check || !check.ok || check.header.id !== source.sessionId)
					throw Object.assign(new Error("Recorded setup transcript is missing or invalid"), { status: 409 });
				path = check.path;
			}
		}
		const h = await pool.create(cwd, path, { sessionDir: setupDir(who), owner: who });
		try {
			await h.client.configureAutomation(
				path && source ? { role: "setup", resumeSessionId: source.sessionId } : { role: "setup" },
			);
			const info = await pool.describe(h);
			const { sessionFile: file, sessionId, messageCount } = info.state;
			if (!file || !isAbsolute(file) || !sessionId || (path && (path !== file || source?.sessionId !== sessionId)))
				throw new Error("Unexpected setup session identity");
			if (source?.hadMessages && !messageCount) throw new Error("Recorded setup transcript loaded without messages");
			const setup = {
				owner: who,
				cwd,
				file,
				sessionId,
				hadMessages: messageCount > 0,
				requireFile: path !== undefined,
			};
			liveSetups.set(h, setup);
			h.client.onEvent((event) => {
				if (event.type === "message_start" || event.type === "message_end") setup.hadMessages = true;
				if (event.type !== "automation_approved" || pool.get(h.key) !== h) return;
				try {
					if (event.setupFile !== setup.file) throw new Error("the setup session changed since creation");
					// The run id is this setup generation's own key. A resumed setup is a new
					// generation, so re-approving a revised draft there starts a new run instead
					// of colliding with the run the earlier generation already launched. Within one
					// generation the child cannot emit a second approval at all.
					runs.launch(who, h.key, setup.file, event.draft, { id: setup.sessionId, cwd: setup.cwd });
				} catch (err) {
					const reason = err instanceof Error ? err.message : String(err);
					hub.publish(
						h.key,
						{
							type: "extension_ui_request",
							method: "notify",
							notifyType: "error",
							message: `The automation did not start: ${reason}. Nothing is running.`,
						},
						who,
					);
					return;
				}
				// The approved conversation no longer controls the run, so the host closes it
				// instead of leaving a live chat whose messages do nothing. The transcript stays
				// readable and the closed setup stays resumable.
				retireClosedSetup(h, setup);
				void pool.stop(h.key);
			});
			return info;
		} catch (err) {
			await pool.stop(h.key);
			throw err;
		}
	}

	async function createSetup(who: string, requestedCwd: string, firstPrompt?: string) {
		if (runs.historyIssue) throw Object.assign(new Error(runs.historyIssue), { status: 503 });
		const info = await startSetup(who, await resolveExistingDirectory(requestedCwd));
		if (firstPrompt) {
			try {
				await pool.get(info.key)?.client.prompt(firstPrompt);
			} catch (err) {
				await pool.stop(info.key);
				throw err;
			}
		}
		return info;
	}

	app.post("/api/automations/setup", async (req, res) => {
		try {
			const cwd = typeof req.body?.cwd === "string" ? req.body.cwd : "";
			const firstPrompt = typeof req.body?.firstPrompt === "string" ? req.body.firstPrompt : undefined;
			res.status(201).json(await createSetup(owner(req), cwd, firstPrompt));
		} catch (err) {
			handleMemoryError(res, err);
		}
	});
	async function resumeSetup(source: SetupSource, inputCwd?: unknown) {
		if (inputCwd !== undefined && typeof inputCwd !== "string")
			throw Object.assign(new Error("Expected an optional project path"), { status: 400 });
		const requestedCwd = inputCwd === source.cwd ? undefined : inputCwd;
		if (resumingSetups.has(source.file))
			throw Object.assign(new Error("Setup resume already in progress"), { status: 409 });
		resumingSetups.add(source.file);
		try {
			const active = await pool.findBySessionFile(source.file);
			if (active) {
				if (!requestedCwd && liveSetups.get(active)?.owner === source.owner) return pool.describe(active);
				throw Object.assign(new Error("Setup transcript is already open"), { status: 409 });
			}
			const cwd = await resolveExistingDirectory(requestedCwd ?? source.cwd);
			const info = await startSetup(source.owner, cwd, source);
			for (const [key, previous] of closedSetups) {
				if (previous.owner === source.owner && previous.file === source.file) closedSetups.delete(key);
			}
			return info;
		} finally {
			resumingSetups.delete(source.file);
		}
	}

	async function inventorySetup(who: string, id: string) {
		const session = (await savedSetups(who)).find((candidate) => candidate.id === id);
		if (!session || !lstatSync(session.path, { throwIfNoEntry: false })?.isFile())
			throw new AutomationNotFound("Unknown saved setup");
		return session;
	}

	app.post("/api/automations/setup/:id/open", async (req, res) => {
		const who = owner(req);
		try {
			const session = await inventorySetup(who, req.params.id);
			res.status(201).json(
				await resumeSetup(
					{
						owner: who,
						cwd: session.cwd,
						file: session.path,
						sessionId: session.id,
						hadMessages: session.messageCount > 0,
						requireFile: true,
					},
					req.body?.cwd,
				),
			);
		} catch (err) {
			if (err instanceof AutomationNotFound) automationError(res, err);
			else handleMemoryError(res, err);
		}
	});

	app.patch("/api/automations/setup/:id", async (req, res) => {
		try {
			const session = await inventorySetup(owner(req), req.params.id);
			const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
			if (!name || name.length > 80) throw new AutomationInput("Setup name must be 1-80 characters");
			if (await pool.findBySessionFile(session.path)) throw new AutomationBusy("Setup is still open");
			await options.renameSession(session.path, name);
			res.json({ ok: true });
		} catch (err) {
			automationError(res, err);
		}
	});

	app.delete("/api/automations/setup/:id", async (req, res) => {
		const who = owner(req);
		try {
			const session = await inventorySetup(who, req.params.id);
			if (await pool.findBySessionFile(session.path)) throw new AutomationBusy("Setup is still open");
			if (runs.list(who).some((run) => run.setupFile === session.path))
				throw new AutomationBusy("A saved run still links to this setup");
			await options.deleteSession(session.path);
			res.json({ ok: true });
		} catch (err) {
			automationError(res, err);
		}
	});

	app.post("/api/automations/:id/resume-setup", async (req, res) => {
		const who = owner(req);
		const run = runs.get(who, req.params.id);
		if (!run) {
			res.status(404).json({ error: "Unknown automation" });
			return;
		}
		try {
			if (!isAbsolute(run.setupFile) || !lstatSync(run.setupFile, { throwIfNoEntry: false })?.isFile()) {
				res.status(409).json({ error: "Recorded setup transcript is missing or invalid" });
				return;
			}
			const check = checkSessionFile(run.setupFile);
			if (!check.ok || (run.setupSession && check.header.id !== run.setupSession.id)) {
				res.status(409).json({ error: "Recorded setup transcript is missing or invalid" });
				return;
			}
			res.status(201).json(
				await resumeSetup(
					{
						owner: who,
						cwd: run.setupSession?.cwd ?? check.header.cwd,
						file: check.path,
						sessionId: check.header.id,
						hadMessages: true,
						requireFile: true,
					},
					req.body?.cwd,
				),
			);
		} catch (err) {
			handleMemoryError(res, err);
		}
	});

	app.post("/api/automations/setup/:key/resume", async (req, res) => {
		const key = req.params.key;
		const who = owner(req);
		const source = closedSetups.get(key);
		if (!source || source.owner !== who) {
			if (pool.get(key)?.automationOwner === who) res.status(409).json({ error: "Setup is still open" });
			else res.status(404).json({ error: "Unknown closed setup" });
			return;
		}
		const body = req.body ?? {};
		if (
			Array.isArray(body) ||
			Object.keys(body).some((name) => name !== "cwd") ||
			(body.cwd !== undefined && typeof body.cwd !== "string")
		) {
			res.status(400).json({ error: "Expected only an optional cwd" });
			return;
		}
		try {
			res.status(201).json(await resumeSetup(source, body.cwd));
		} catch (err) {
			handleMemoryError(res, err);
		}
	});
	app.use("/api/runtimes/:key", (req, res, next) => {
		const h = pool.get(String(req.params.key));
		if (h?.automationOwner && (h.automationOwner !== owner(req) || (!h.automationRole && !liveSetups.has(h)))) {
			res.status(404).json({ error: "Unknown automation session" });
			return;
		}
		if (
			h?.automationRole &&
			req.method !== "GET" &&
			!(req.method === "POST" && /^\/extension-ui-response\/?$/i.test(req.path))
		) {
			res.status(409).json({ error: "This session is managed by the automation. Stop the run from Automate." });
			return;
		}
		if (h?.automationOwner && req.method === "POST" && /^\/(?:new-session|fork|resume|import)\/?$/i.test(req.path)) {
			res.status(409).json({ error: "Setup chats keep the same transcript. Use New automation to start over." });
			return;
		}
		next();
	});
	// -- runtimes ---------------------------------------------------------------
	app.post("/api/runtimes", (req, res) => {
		(async () => {
			const requestedCwd = typeof req.body?.cwd === "string" ? req.body.cwd : "";
			const cwd = await resolveExistingDirectory(requestedCwd);
			const sessionPath = typeof req.body?.sessionPath === "string" ? req.body.sessionPath : undefined;
			if (sessionPath) {
				const setup = ownedSetupPath(req, sessionPath);
				if (setup) {
					res.status(201).json(await resumeSetup(setup, cwd));
					return;
				}
			}
			const firstPrompt = typeof req.body?.firstPrompt === "string" ? req.body.firstPrompt : undefined;
			if (req.body?.automationSetup === true && !sessionPath) {
				res.status(201).json(await createSetup(owner(req), cwd, firstPrompt));
				return;
			}
			const handle = await pool.create(cwd, sessionPath);
			log(`runtime ${handle.key} started in ${cwd}${sessionPath ? ` (resume ${basename(sessionPath)})` : ""}`);
			if (firstPrompt) await handle.client.prompt(firstPrompt);
			res.status(201).json(await pool.describe(handle));
		})().catch((err) => handleMemoryError(res, err));
	});

	app.delete("/api/runtimes/:key", (req, res) => {
		const handle = pool.get(req.params.key);
		const setup = handle && liveSetups.get(handle);
		pool
			.stop(req.params.key)
			.then((stopped) => {
				if (!stopped) {
					res.status(404).json({ error: `No runtime ${String(req.params.key)}` });
					return;
				}
				if (setup && handle) retireClosedSetup(handle, setup);
				images.removeRuntime(String(req.params.key));
				log(`runtime ${String(req.params.key)} stopped`);
				res.json({ ok: true });
			})
			.catch((err) => res.status(500).json({ error: String(err?.message ?? err) }));
	});

	/** Helper: run an async op against a pooled runtime with uniform errors. */
	function withRuntime(
		req: Request,
		res: Response,
		fn: (handle: NonNullable<ReturnType<RuntimePool["get"]>>) => Promise<unknown>,
	): void {
		const handle = pool.get(String(req.params.key));
		if (!handle) {
			res.status(404).json({ error: `No runtime ${String(req.params.key)}` });
			return;
		}
		fn(handle)
			.then((data) => res.json(data ?? { ok: true }))
			.catch((err) => {
				res.status(502).json({ error: String(err?.message ?? err) });
			});
	}

	app.get("/api/runtimes/:key", (req, res) => {
		withRuntime(req, res, (h) => pool.describe(h));
	});

	/**
	 * Atomic drill-in snapshot. snapshotDashboard performs exactly one RPC and
	 * consumes its marker barrier, so no independently-read runtime fields can
	 * describe different moments in a live turn.
	 */
	app.get("/api/runtimes/:key/hydrate", (req, res) => {
		withRuntime(req, res, async (h) => toRuntimeHydration(await pool.snapshotDashboard(h)));
	});

	app.get("/api/runtimes/:key/messages", (req, res) => {
		withRuntime(req, res, async (h) => ({
			messages: images.project(await h.client.getMessages(), { runtimeKey: h.key }),
		}));
	});

	const sendImage = async (
		req: Request,
		res: Response,
		scope: DashboardImageScope,
		variant: "preview" | "original",
		loadAuthoritative: () => Promise<unknown>,
	): Promise<void> => {
		const id = String(req.params.id);
		if (!DASHBOARD_IMAGE_ID_PATTERN.test(id)) {
			res.status(400).json({ error: "Invalid dashboard image ID" });
			return;
		}
		try {
			const image =
				variant === "preview"
					? await images.preview(scope, id, loadAuthoritative)
					: await images.original(scope, id, loadAuthoritative);
			res.set({
				"Content-Type": image.mimeType,
				"Content-Length": String(image.bytes.byteLength),
				"X-Content-Type-Options": "nosniff",
				"Cache-Control": "private, max-age=31536000, immutable",
			});
			res.send(Buffer.from(image.bytes));
		} catch (error) {
			if (error instanceof DashboardImageNotFoundError) {
				res.status(404).json({ error: error.message });
			} else if (error instanceof DashboardImagePreviewError) {
				res.status(422).json({ error: error.message });
			} else {
				res.status(502).json({
					error: `Image source unavailable: ${error instanceof Error ? error.message : String(error)}`,
				});
			}
		}
	};

	app.get("/api/automations/:runId/transcripts/:ref/images/:id/:variant", (req, res) => {
		const { runId, ref, variant } = req.params;
		const source = automationTranscript(owner(req), runId, ref);
		if (!source || (variant !== "preview" && variant !== "original")) {
			res.status(404).json({ error: "Unknown automation transcript image" });
			return;
		}
		void sendImage(req, res, automationImageScope(runId, ref, source.file), variant, async () =>
			readSubagentMessages({ sessionFile: source.file }),
		);
	});

	app.get("/api/runtimes/:key/images/:id/:variant", (req, res) => {
		const key = String(req.params.key);
		const variant = String(req.params.variant);
		if (variant !== "preview" && variant !== "original") {
			res.status(404).json({ error: "Unknown dashboard image variant" });
			return;
		}
		const handle = pool.get(key);
		if (!handle) {
			res.status(404).json({ error: `No runtime ${key}` });
			return;
		}
		void sendImage(req, res, { runtimeKey: key }, variant, () => handle.client.getMessages());
	});

	app.get("/api/runtimes/:key/subagents/:agentId/images/:id/:variant", (req, res) => {
		const key = String(req.params.key);
		const agentId = String(req.params.agentId);
		const variant = String(req.params.variant);
		if (variant !== "preview" && variant !== "original") {
			res.status(404).json({ error: "Unknown dashboard image variant" });
			return;
		}
		const handle = pool.get(key);
		if (!handle) {
			res.status(404).json({ error: `No runtime ${key}` });
			return;
		}
		void sendImage(req, res, { runtimeKey: key, agentId }, variant, async () => {
			const agents = await handle.client.listBackgroundAgents();
			const agent = agents.find((candidate) => candidate.agentId === agentId);
			if (!agent) throw new DashboardImageNotFoundError(`No background agent ${agentId} in this runtime`);
			return readSubagentMessages(agent);
		});
	});

	app.get("/api/runtimes/:key/pending", (req, res) => {
		withRuntime(req, res, (h) => h.client.getPendingMessages());
	});

	app.get("/api/runtimes/:key/subagents/:agentId/pending", (req, res) => {
		withRuntime(req, res, (h) => h.client.getBackgroundAgentPending(String(req.params.agentId)));
	});

	// Stop exactly one background agent (user stop from the subagent drill-in). The
	// parent run and sibling agents are untouched; completion arrives over SSE as
	// background_agent_end with cancelled: true.
	app.post("/api/runtimes/:key/subagents/:agentId/abort", (req, res) => {
		withRuntime(req, res, (h) => h.client.abortBackgroundAgent(String(req.params.agentId)));
	});

	app.post("/api/runtimes/:key/subagents/:agentId/steer", (req, res) => {
		const { message } = req.body ?? {};
		if (typeof message !== "string" || message.length === 0) {
			res.status(400).json({ error: "message is required" });
			return;
		}
		withRuntime(req, res, (h) => h.client.steerBackgroundAgent(String(req.params.agentId), message));
	});

	app.post("/api/runtimes/:key/dequeue", (req, res) => {
		withRuntime(req, res, (h) => h.client.clearPendingMessages());
	});

	function parseImages(body: unknown): ImageAttachmentDto[] | undefined | "invalid" {
		const images = (body as { images?: unknown } | undefined)?.images;
		if (images === undefined) return undefined;
		if (!Array.isArray(images)) return "invalid";
		const parsed: ImageAttachmentDto[] = [];
		for (const image of images) {
			if (
				!image ||
				typeof image !== "object" ||
				typeof (image as { data?: unknown }).data !== "string" ||
				typeof (image as { mimeType?: unknown }).mimeType !== "string"
			) {
				return "invalid";
			}
			parsed.push({ data: (image as ImageAttachmentDto).data, mimeType: (image as ImageAttachmentDto).mimeType });
		}
		return parsed;
	}

	app.post("/api/runtimes/:key/prompt", (req, res) => {
		const { message, mode } = req.body ?? {};
		if (typeof message !== "string" || message.length === 0) {
			res.status(400).json({ error: "message is required" });
			return;
		}
		const images = parseImages(req.body);
		if (images === "invalid") {
			res.status(400).json({ error: "images must be an array of {data, mimeType} objects" });
			return;
		}
		const rpcImages = images?.map((image) => ({
			type: "image" as const,
			data: image.data,
			mimeType: image.mimeType,
		}));
		withRuntime(req, res, async (h) => {
			if (mode === "steer") await h.client.steer(message, rpcImages);
			else if (mode === "follow_up") await h.client.followUp(message, rpcImages);
			else await h.client.prompt(message, rpcImages);
		});
	});

	app.post("/api/runtimes/:key/abort", (req, res) => {
		withRuntime(req, res, (h) => h.client.abort());
	});

	app.post("/api/runtimes/:key/abort-compaction", (req, res) => {
		withRuntime(req, res, (h) => h.client.abortCompaction());
	});

	app.post("/api/runtimes/:key/abort-retry", (req, res) => {
		withRuntime(req, res, (h) => h.client.abortRetry());
	});

	app.post("/api/runtimes/:key/model", (req, res) => {
		const { provider, modelId } = req.body ?? {};
		if (typeof provider !== "string" || typeof modelId !== "string") {
			res.status(400).json({ error: "provider and modelId are required" });
			return;
		}
		withRuntime(req, res, (h) => pool.setModel(h, provider, modelId));
	});

	app.get("/api/runtimes/:key/models", (req, res) => {
		withRuntime(req, res, async (h) => ({ models: await h.client.getAvailableModels() }));
	});

	app.post("/api/runtimes/:key/thinking", (req, res) => {
		const { level } = req.body ?? {};
		if (typeof level !== "string") {
			res.status(400).json({ error: "level is required" });
			return;
		}
		withRuntime(req, res, (h) => pool.setThinkingLevel(h, level as never));
	});

	app.post("/api/runtimes/:key/compact", (req, res) => {
		const instructions = typeof req.body?.instructions === "string" ? req.body.instructions : undefined;
		withRuntime(req, res, (h) => h.client.compact(instructions));
	});

	app.post("/api/runtimes/:key/new-session", (req, res) => {
		withRuntime(req, res, (h) => h.client.newSession());
	});

	app.post("/api/runtimes/:key/reload", (req, res) => {
		withRuntime(req, res, async (h) => {
			await h.client.reload();
			return { ok: true };
		});
	});

	app.post("/api/runtimes/:key/dream", (req, res) => {
		const args = typeof req.body?.args === "string" ? req.body.args : undefined;
		withRuntime(req, res, (h) => h.client.dream(args));
	});

	app.post("/api/runtimes/:key/import", (req, res) => {
		const inputPath = typeof req.body?.inputPath === "string" ? req.body.inputPath.trim() : "";
		if (!inputPath) {
			res.status(400).json({ error: "inputPath is required" });
			return;
		}
		withRuntime(req, res, (h) => h.client.importJsonl(inputPath));
	});

	app.post("/api/runtimes/:key/name", (req, res) => {
		const { name } = req.body ?? {};
		if (typeof name !== "string" || name.length === 0) {
			res.status(400).json({ error: "name is required" });
			return;
		}
		withRuntime(req, res, (h) => h.client.setSessionName(name));
	});

	app.get("/api/runtimes/:key/stats", (req, res) => {
		withRuntime(req, res, (h) => h.client.getSessionStats());
	});

	app.get("/api/runtimes/:key/performance", (req, res) => {
		withRuntime(req, res, (h) => h.client.getPerformanceStats());
	});

	app.get("/api/runtimes/:key/resources", (req, res) => {
		withRuntime(req, res, (h) => h.client.getResources());
	});

	app.get("/api/runtimes/:key/commands", (req, res) => {
		withRuntime(req, res, async (h) => ({ commands: await h.client.getCommands() }));
	});

	app.get("/api/runtimes/:key/branch", (req, res) => {
		withRuntime(req, res, async (h) => ({ branch: await h.client.getGitBranch() }));
	});

	app.get("/api/runtimes/:key/fork-messages", (req, res) => {
		withRuntime(req, res, async (h) => ({ messages: await h.client.getForkMessages() }));
	});

	app.post("/api/runtimes/:key/fork", (req, res) => {
		const { entryId } = req.body ?? {};
		if (typeof entryId !== "string") {
			res.status(400).json({ error: "entryId is required" });
			return;
		}
		withRuntime(req, res, (h) => h.client.fork(entryId));
	});

	app.get("/api/runtimes/:key/tree", (req, res) => {
		withRuntime(req, res, (h) => h.client.getTree());
	});

	app.post("/api/runtimes/:key/tree", (req, res) => {
		const targetId = typeof req.body?.targetId === "string" ? req.body.targetId : "";
		if (!targetId) {
			res.status(400).json({ error: "targetId is required" });
			return;
		}
		withRuntime(req, res, (h) => h.client.navigateTree(targetId));
	});

	app.get("/api/runtimes/:key/sessions", (req, res) => {
		withRuntime(req, res, async (h) => ({
			sessions: await Promise.all((await h.client.listSessions()).map(projectSessionInfo)),
		}));
	});

	app.post("/api/runtimes/:key/resume", (req, res) => {
		const sessionPath = typeof req.body?.sessionPath === "string" ? req.body.sessionPath : "";
		if (!sessionPath) {
			res.status(400).json({ error: "sessionPath is required" });
			return;
		}
		withRuntime(req, res, (h) => h.client.switchSession(sessionPath));
	});

	app.get("/api/runtimes/:key/export-html", (req, res) => {
		const handle = pool.get(String(req.params.key));
		if (!handle) {
			res.status(404).json({ error: `No runtime ${String(req.params.key)}` });
			return;
		}
		handle.client
			.exportHtml()
			.then(({ path }) => {
				res.download(path);
			})
			.catch((err) => res.status(502).json({ error: String(err?.message ?? err) }));
	});

	app.get("/api/runtimes/:key/background-agents", (req, res) => {
		withRuntime(req, res, async (h) => ({ agents: await h.client.listBackgroundAgents() }));
	});

	app.get("/api/runtimes/:key/subagents/:agentId/messages", (req, res) => {
		const agentId = String(req.params.agentId);
		withRuntime(req, res, async (h) => {
			// The runtime's registry is authoritative for status + log location.
			const agents = await h.client.listBackgroundAgents();
			const agent = agents.find((a) => a.agentId === agentId);
			if (!agent) throw new Error(`No background agent ${agentId} in this runtime`);
			let messages: unknown[];
			try {
				messages = readSubagentMessages(agent);
			} catch (error) {
				const failedBeforeSpawn =
					agent.arbitrations !== undefined &&
					agent.arbitrations.length > 0 &&
					agent.arbitrations.every((record) => record.status === "failure");
				// A user stop while the agent was queued or before it spawned leaves no log.
				const cancelledWithoutLog = agent.status === "cancelled";
				if (!(error instanceof SubagentSessionLogNotFoundError) || !(failedBeforeSpawn || cancelledWithoutLog)) {
					throw error;
				}
				messages = [];
			}
			return { agent, messages: images.project(messages, { runtimeKey: h.key, agentId }) };
		});
	});

	app.post("/api/runtimes/:key/extension-ui-response", (req, res) => {
		const handle = pool.get(String(req.params.key));
		if (!handle) {
			res.status(404).json({ error: `No runtime ${String(req.params.key)}` });
			return;
		}
		try {
			if (req.body?.type !== "extension_ui_response" || typeof req.body.id !== "string") {
				res.status(400).json({ error: "Expected extension UI response" });
				return;
			}
			handle.client.sendExtensionUIResponse(req.body);
			res.json({ ok: true });
		} catch (err) {
			res.status(502).json({ error: String((err as Error)?.message ?? err) });
		}
	});

	// -- disk sessions -----------------------------------------------------------
	app.delete("/api/sessions", (req, res) => {
		const path = typeof req.body?.path === "string" ? req.body.path : "";
		if (!path) {
			res.status(400).json({ error: "path is required" });
			return;
		}
		(async () => {
			const setup = ownedSetupPath(req, path);
			if (
				setup &&
				((await pool.findBySessionFile(setup.file)) ||
					runs.list(setup.owner).some((run) => run.setupFile === setup.file && run.endedAt === undefined))
			) {
				res.status(409).json({ error: "Stop this automation before deleting its setup session." });
				return;
			}
			const result = await options.deleteSession(setup?.file ?? path);
			log(`session deleted: ${path}`);
			hub.publish("", { type: "disk_sessions_changed" });
			res.json(result ?? { ok: true });
		})().catch((err) => handleMemoryError(res, err));
	});

	app.post("/api/sessions/rename", (req, res) => {
		const path = typeof req.body?.path === "string" ? req.body.path : "";
		const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
		if (!path) {
			res.status(400).json({ error: "path is required" });
			return;
		}
		if (!name) {
			res.status(400).json({ error: "name is required" });
			return;
		}
		const check = checkSessionFile(path);
		if (!check.ok) {
			res.status(400).json({ error: check.error });
			return;
		}
		(async () => {
			ownedSetupPath(req, path);
			// A runtime holding this session keeps its entries in memory and may rewrite the
			// file, so rename through it rather than appending behind its back. The runtime
			// re-checks that it still holds this file when the rename arrives, so a session
			// switch after the lookup fails loudly instead of renaming the wrong session.
			const owner = await pool.findBySessionFile(check.path);
			if (owner) {
				try {
					await owner.client.setSessionName(name, { sessionPath: check.path });
				} catch (err) {
					res.status(502).json({ error: String((err as Error)?.message ?? err) });
					return;
				}
				log(`session renamed via runtime ${owner.key}: ${check.path}`);
			} else {
				await options.renameSession(check.path, name);
				log(`session renamed: ${check.path}`);
			}
			hub.publish("", { type: "disk_sessions_changed" });
			res.json({ name });
		})().catch((err) => res.status(500).json({ error: String(err?.message ?? err) }));
	});

	/** Generate a title for a saved session with the runtime tab-title generator (read-only). */
	app.post("/api/sessions/title", (req, res) => {
		const path = typeof req.body?.path === "string" ? req.body.path : "";
		if (!path) {
			res.status(400).json({ error: "path is required" });
			return;
		}
		const check = checkSessionFile(path);
		if (!check.ok) {
			res.status(400).json({ error: check.error });
			return;
		}
		try {
			ownedSetupPath(req, path);
		} catch (err) {
			handleMemoryError(res, err);
			return;
		}
		// Run in a utility runtime in the session's recorded project when that directory still
		// exists, so project-local Explore agent and agentModels settings apply as they would for
		// a live session there; otherwise use the home utility runtime.
		const recordedCwd = typeof check.header.cwd === "string" ? check.header.cwd : "";
		const runtimeCwd = recordedCwd
			? resolveExistingDirectory(recordedCwd).catch(() => undefined)
			: Promise.resolve(undefined);
		void runtimeCwd.then((cwd) => withAnyRuntime(res, (h) => h.client.generateSessionTitle(check.path), cwd));
	});

	// -- settings ------------------------------------------------------------------
	// Settings are process-global persistent defaults. They route through hidden
	// utility runtimes instead of whichever user session happened to open first.
	// Agent-definition discovery is cwd-sensitive, so callers may pass an explicit
	// project cwd for endpoints that need project-local .dreb/agents.
	function withAnyRuntime(
		res: Response,
		fn: (h: NonNullable<ReturnType<RuntimePool["get"]>>) => Promise<unknown>,
		cwd?: string,
	) {
		pool
			.ensureUtilityRuntime(cwd)
			.then((handle) => fn(handle))
			.then((data) => res.json(data ?? { ok: true }))
			.catch((err) => {
				res.status(502).json({ error: String(err?.message ?? err) });
			});
	}

	function optionalSettingsCwd(req: Request, res: Response): string | undefined | null {
		if (req.query.cwd === undefined) return undefined;
		if (typeof req.query.cwd !== "string" || !req.query.cwd.trim()) {
			res.status(400).json({ error: "cwd must be a non-empty path" });
			return null;
		}
		if (!existsSync(req.query.cwd)) {
			res.status(400).json({ error: `cwd does not exist: ${req.query.cwd}` });
			return null;
		}
		try {
			if (!statSync(req.query.cwd).isDirectory()) {
				res.status(400).json({ error: `cwd is not a directory: ${req.query.cwd}` });
				return null;
			}
		} catch (error) {
			res.status(400).json({ error: `cannot access cwd ${req.query.cwd}: ${(error as Error).message}` });
			return null;
		}
		return req.query.cwd;
	}

	app.get("/api/settings", (req, res) => {
		const cwd = optionalSettingsCwd(req, res);
		if (cwd === null) return;
		withAnyRuntime(res, (h) => h.client.getSettings(), cwd);
	});

	app.get("/api/settings/models", (req, res) => {
		const cwd = optionalSettingsCwd(req, res);
		if (cwd === null) return;
		withAnyRuntime(res, async (h) => ({ models: await h.client.getAvailableModels() }), cwd);
	});

	app.get("/api/settings/agent-types", (req, res) => {
		const cwd = typeof req.query.cwd === "string" && req.query.cwd.trim() ? req.query.cwd : undefined;
		if (cwd && !existsSync(cwd)) {
			res.status(400).json({ error: `cwd does not exist: ${cwd}` });
			return;
		}
		withAnyRuntime(res, async (h) => ({ agentTypes: await h.client.listAgentTypes() }), cwd);
	});

	app.get("/api/daily-cost", (_req, res) => {
		withAnyRuntime(res, async (h) => h.client.getDailyCost());
	});

	app.put("/api/settings", (req, res) => {
		const cwd = optionalSettingsCwd(req, res);
		if (cwd === null) return;
		withAnyRuntime(res, (h) => h.client.setSettings(req.body ?? {}), cwd);
	});

	app.get("/api/version", (_req, res) => {
		withAnyRuntime(res, async (h) => ({ version: await h.client.getVersion() }));
	});

	app.post("/api/settings/remove-trusted", (req, res) => {
		const rawPath = typeof req.body?.path === "string" ? req.body.path : "";
		if (!rawPath) {
			res.status(400).json({ error: "path is required" });
			return;
		}
		pool
			.ensureUtilityRuntime()
			.then(async (handle) => {
				const result = await handle.client.removeTrustedContextFolder(rawPath);
				log(`context trust configured remove: ${rawPath}`);
				res.json(result);
			})
			.catch((err) => res.status(err?.status ?? 502).json({ error: String(err?.message ?? err) }));
	});

	// -- server lifecycle ----------------------------------------------------------
	// Build/version of the *server* process (distinct from a freshly-spawned RPC
	// child's version) so a stale long-running service is visible at a glance.
	app.get("/api/server/info", (_req, res) => {
		res.json({
			version: options.serverVersion ?? null,
			startedAt: serverStartedAt,
			// systemd sets INVOCATION_ID; other supervisors set LISTEN_PID. Best-effort.
			supervised: Boolean(process.env.INVOCATION_ID || process.env.LISTEN_PID),
			restartable: Boolean(options.onRestart),
		});
	});

	app.post("/api/server/restart", (_req, res) => {
		if (!options.onRestart) {
			res.status(501).json({
				error: "Restart is unavailable — the dashboard is not running under a supervisor that can respawn it",
			});
			return;
		}
		log("restart requested via API");
		res.json({ ok: true, restarting: true });
		// Defer so the HTTP response flushes before the process exits.
		setTimeout(() => options.onRestart?.(), 100);
	});

	// -- files -----------------------------------------------------------------------
	app.get("/api/files", (req, res) => {
		const path = typeof req.query.path === "string" ? req.query.path : filesHomeDir();
		files
			.list(path)
			.then(async (listing) => {
				const handle = await pool.ensureUtilityRuntime();
				const contextTrust = await handle.client.evaluateContextTrust(listing.path);
				res.json({ ...listing, contextTrust });
			})
			.catch((err) => res.status(err?.status ?? 502).json({ error: String(err?.message ?? err) }));
	});

	function contextTrustMutation(
		req: Request,
		res: Response,
		operation: "trustContextFolder" | "untrustContextFolder",
	): void {
		const rawPath = typeof req.body?.path === "string" ? req.body.path : "";
		if (!rawPath) {
			res.status(400).json({ error: "path is required" });
			return;
		}
		files
			.resolveDirectory(rawPath)
			.then(async (path) => {
				const handle = await pool.ensureUtilityRuntime();
				const result = await handle.client[operation](path);
				log(`context trust ${operation === "trustContextFolder" ? "add" : "remove"}: ${path}`);
				res.json(result);
			})
			.catch((err) => res.status(err?.status ?? 502).json({ error: String(err?.message ?? err) }));
	}

	app.post("/api/files/trust", (req, res) => contextTrustMutation(req, res, "trustContextFolder"));
	app.post("/api/files/untrust", (req, res) => contextTrustMutation(req, res, "untrustContextFolder"));

	app.get("/api/files/places", (_req, res) => {
		const roots = [...new Set(pool.list().map((h) => h.cwd))];
		res.json({ places: defaultPlaces(filesHomeDir(), roots) });
	});

	app.get("/api/files/download", (req, res) => {
		const path = typeof req.query.path === "string" ? req.query.path : "";
		files
			.resolveDownload(path)
			.then(({ path: real }) => {
				// send's default (dotfiles: "ignore") would 404 any dot-prefixed
				// component; resolveDownload already canonicalized and validated.
				// The explicit filename keeps the Content-Disposition identical to
				// the no-filename form (content-disposition basenames internally).
				res.download(real, basename(real), { dotfiles: "allow" });
			})
			.catch((err) => res.status(err?.status ?? 500).json({ error: String(err?.message ?? err) }));
	});

	app.post("/api/files/upload", (req, res) => {
		(async () => {
			const dir = typeof req.query.dir === "string" ? req.query.dir : "";
			const name = typeof req.query.name === "string" ? req.query.name : "";
			const overwrite = req.query.overwrite === "true";
			const upload = await files.prepareUpload(dir, name, overwrite);
			try {
				await new Promise<void>((resolve, reject) => {
					let settled = false;
					const fail = (err: unknown) => {
						if (settled) return;
						settled = true;
						upload.stream.destroy();
						reject(err);
					};
					req.pipe(upload.stream);
					upload.stream.on("finish", () => {
						if (settled) return;
						settled = true;
						resolve();
					});
					upload.stream.on("error", fail);
					req.on("error", fail);
					req.on("aborted", () => fail(Object.assign(new Error("Upload aborted"), { status: 499 })));
				});
				await upload.commit();
				res.json({ path: upload.path });
			} catch (err) {
				await upload.cleanup();
				throw err;
			}
		})().catch((err) => {
			if (!res.headersSent) res.status(err?.status ?? 500).json({ error: String(err?.message ?? err) });
		});
	});

	app.post("/api/files/mkdir", (req, res) => {
		const { dir, name } = req.body ?? {};
		if (typeof dir !== "string" || typeof name !== "string") {
			res.status(400).json({ error: "dir and name are required" });
			return;
		}
		files
			.mkdir(dir, name)
			.then((path) => res.json({ path }))
			.catch((err) => res.status(err?.status ?? 500).json({ error: String(err?.message ?? err) }));
	});

	// -- static client -----------------------------------------------------------------
	if (options.staticDir) {
		app.use(express.static(options.staticDir));
		// SPA fallback: serve index.html for non-API GETs (client-side routing).
		// Same case-insensitive API boundary as the auth middleware, so a case
		// variant of an API path can never be answered with the app shell here.
		app.get(/^\/(?!api(?:\/|$))/i, (_req, res) => {
			res.sendFile(join(options.staticDir!, "index.html"));
		});
	}

	return app;
}
