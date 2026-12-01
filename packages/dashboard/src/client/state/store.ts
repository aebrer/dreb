/**
 * App store — Solid reactive wrapper around the pure reducer. The reducer
 * mutates plain objects; this store uses the Solid store as the source of
 * truth and applies reducer mutations through produce for fine-grained updates.
 */

import { createSignal } from "solid-js";
import { createStore, produce } from "solid-js/store";
import type {
	ActiveRuntimeSnapshotDto,
	EventEnvelope,
	FleetDto,
	FleetRuntimeSnapshotDto,
	FleetSnapshotEventDto,
	RuntimeInfoDto,
	SessionStateDto,
	SessionStatsDto,
} from "../../shared/protocol.js";
import { type AuthStatusResponse, api, connectEvents, type EventConnectionStatus } from "../api.js";
import { evictComposerMemory } from "./composer-memory.js";
import {
	applySessionEvent,
	capBackgroundAgents,
	createSessionViewState,
	createStatusLineEntry,
	deriveProviderErrorState,
	dismissToast as dismissReducerToast,
	extensionUiRequestFromEvent,
	messagesToEntries,
	resolveUiRequest as resolveReducerUiRequest,
	type SessionRuntime,
	type SessionViewState,
	syncCompactionStatusEntry,
	type Toast,
	updateAttention,
} from "./reducer.js";

export type Route =
	| { screen: "fleet" }
	| { screen: "automate" }
	| { screen: "automation"; runId: string; ref: string }
	| { screen: "session"; key: string; automationSetup?: boolean }
	| { screen: "subagent"; key: string; agentId: string }
	| { screen: "files"; path?: string }
	| { screen: "memories" }
	| { screen: "settings"; target?: "scoped-models"; cwd?: string }
	| { screen: "pairing" };

function parseHash(): Route {
	const hash = window.location.hash.replace(/^#\/?/, "");
	const [path, query = ""] = hash.split("?", 2);
	const [head, ...rest] = path.split("/");
	if (head === "session" && rest[0]) {
		if (rest[1] === "subagent" && rest[2]) return { screen: "subagent", key: rest[0], agentId: rest[2] };
		return { screen: "session", key: rest[0] };
	}
	if (head === "automate") {
		if (rest[0] === "setup" && rest[1]) return { screen: "session", key: rest[1], automationSetup: true };
		return { screen: "automate" };
	}
	if (
		head === "automation" &&
		rest.length === 2 &&
		rest[0] &&
		/^(setup|work|guard-\d+|report|decisions)$/.test(rest[1])
	) {
		try {
			return { screen: "automation", runId: decodeURIComponent(rest[0]), ref: rest[1] };
		} catch {
			return { screen: "automate" };
		}
	}
	if (head === "files") return { screen: "files", path: rest.length ? decodeURIComponent(rest.join("/")) : undefined };
	if (head === "memories") return { screen: "memories" };
	if (head === "settings") {
		if (rest[0] === "scoped-models") {
			const cwd = new URLSearchParams(query).get("cwd") || undefined;
			return { screen: "settings", target: "scoped-models", ...(cwd ? { cwd } : {}) };
		}
		return { screen: "settings" };
	}
	if (head === "pairing") return { screen: "pairing" };
	return { screen: "fleet" };
}

function routeSessionKey(route: Route): string | undefined {
	return route.screen === "session" || route.screen === "subagent" ? route.key : undefined;
}

export function routeToHash(route: Route): string {
	switch (route.screen) {
		case "fleet":
			return "#/";
		case "automate":
			return "#/automate";
		case "automation":
			return `#/automation/${encodeURIComponent(route.runId)}/${encodeURIComponent(route.ref)}`;
		case "session":
			return route.automationSetup ? `#/automate/setup/${route.key}` : `#/session/${route.key}`;
		case "subagent":
			return `#/session/${route.key}/subagent/${route.agentId}`;
		case "files":
			return route.path ? `#/files/${encodeURIComponent(route.path)}` : "#/files";
		case "memories":
			return "#/memories";
		case "settings":
			return route.target === "scoped-models"
				? `#/settings/scoped-models${route.cwd ? `?cwd=${encodeURIComponent(route.cwd)}` : ""}`
				: "#/settings";
		case "pairing":
			return "#/pairing";
	}
}

const MAX_NOTICES = 20;
const MAX_PENDING_RESYNC_ENVELOPES = 2_000;
/** Matches the server's replay budget and bounds projected frame retention in the browser. */
const MAX_PENDING_RESYNC_BYTES = 3 * 1024 * 1024;
/** A hydrate is also a snapshot/replay transaction, with the same bounded browser budget. */
const MAX_PENDING_HYDRATION_ENVELOPES = MAX_PENDING_RESYNC_ENVELOPES;
const MAX_PENDING_HYDRATION_BYTES = MAX_PENDING_RESYNC_BYTES;
const RESYNC_TIMEOUT_MS = 30_000;
const FLEET_STATS_REQUEST_TIMEOUT_MS = 10_000;
const RESYNC_RETRY_BASE_MS = 1_000;
const RESYNC_RETRY_MAX_MS = 30_000;
const PAIRING_EXPIRY_RETRY_BASE_MS = 5_000;
const PAIRING_EXPIRY_RETRY_MAX_MS = 5 * 60_000;
const MAX_TIMER_DELAY_MS = 2_147_000_000;
const textEncoder = new TextEncoder();

interface PendingResync {
	queued: EventEnvelope[];
	queuedBytes: number;
	state: "active" | "failed";
	controller: AbortController;
	barrierSeq?: number;
}

interface HydrationGuardToken {
	revision: number;
	generation: number;
	epoch: number;
}

interface PendingHydration {
	guard: HydrationGuardToken;
	queued: EventEnvelope[];
	queuedBytes: number;
}

interface PendingRuntimeSetting<T> {
	value: T;
	settingsRevision: number;
}

interface PendingRuntimeSettings {
	model?: PendingRuntimeSetting<NonNullable<SessionStateDto["model"]>>;
	thinkingLevel?: PendingRuntimeSetting<string>;
	availableThinkingLevels?: PendingRuntimeSetting<string[]>;
}

function restoreSnapshotOutcomeState(session: SessionViewState, messages: any[], snapshotState: SessionStateDto): void {
	session.statusEntries = session.statusEntries.filter((entry) => entry.key !== "retry");
	const retryAttempt = snapshotState.retryAttempt ?? 0;
	if (snapshotState.isRetrying && retryAttempt > 0) {
		const failedAttempt = session.entries.findLast(
			(entry) => entry.kind === "assistant" && entry.stopReason === "error",
		);
		const errorSuffix = failedAttempt?.errorMessage ? ` — ${failedAttempt.errorMessage}` : "";
		session.statusEntries.push(
			createStatusLineEntry({
				key: "retry",
				text: `retrying (attempt ${retryAttempt})${errorSuffix}`,
				tone: "warning",
			}),
		);
	}
	// The snapshot's `compacting` flag is authoritative: sync the matching
	// status entry so re-entering a compacting session restores the banner
	// and its stop control even when the start event was not replayed.
	// session.compacting was set from the same snapshot state by both callers.
	syncCompactionStatusEntry(session);
	deriveProviderErrorState(
		session,
		messages,
		snapshotState.isStreaming || snapshotState.isRetrying || snapshotState.isCompacting,
	);
}

export function findSessionRuntime(
	key: string,
	sessions: Record<string, SessionViewState>,
	fleet: FleetDto,
): SessionRuntime | undefined {
	return sessions[key]?.automationRuntime ?? fleet.runtimes.find((runtime) => runtime.key === key);
}

export function createAppStore() {
	// sessions: reactive source of truth; reducer mutations are applied through
	// Solid's produce so text deltas touch only the mutated leaf.
	const [sessions, setSessions] = createStore<Record<string, SessionViewState>>({});
	// Per-session monotonic revision — bumped on EVERY applied envelope, including
	// in-place streaming mutations that don't change entries.length. Autoscroll
	// effects subscribe to this (entries.length alone misses text deltas).
	const [revisions, setRevisions] = createStore<Record<string, number>>({});
	const [route, setRouteSignal] = createSignal<Route>(parseHash());
	const [fleet, setFleet] = createSignal<FleetDto>({ runtimes: [], diskSessions: [] });
	const [fleetError, setFleetError] = createSignal<string>();
	const [fleetStatsError, setFleetStatsError] = createSignal<string>();
	const [resyncError, setResyncError] = createSignal<string>();
	const [resyncing, setResyncing] = createSignal(false);
	const [auth, setAuth] = createSignal<(AuthStatusResponse & { error?: string }) | undefined>();
	const [connection, setConnection] = createSignal<EventConnectionStatus>({ state: "disconnected", attempt: 0 });
	const connected = () => connection().state === "connected";
	const [notices, setNotices] = createSignal<Toast[]>([]);
	const hydrationGenerations = new Map<string, number>();
	const taskRevisions = new Map<string, number>();
	/** Per-key HTTP snapshot/replay transactions. Live envelopes still render immediately. */
	const pendingHydrations = new Map<string, PendingHydration>();
	let hydrationEpoch = 0;
	let noticeCounter = 0;
	let resyncPromise: Promise<void> | undefined;
	let pendingResync: PendingResync | undefined;
	let resyncRetryTimer: ReturnType<typeof setTimeout> | undefined;
	let resyncRetryPreviousConnection: EventConnectionStatus | undefined;
	let resyncRetryOwnsConnectionStatus = false;
	let resyncRetryAttempt = 0;
	let retryAfterCurrentResync = false;
	let authoritativeBarrierSeq: number | undefined;
	/** Invalidates in-flight full fleet reads after any narrower authoritative mutation. */
	let fleetMutationGeneration = 0;
	/** Per-runtime state freshness prevents unrelated fleet mutations from invalidating hydrates and stats. */
	const fleetRuntimeStateGenerations = new Map<string, number>();
	/** Latest non-snapshot state generation for each runtime, retained across later snapshots. */
	const latestFleetRuntimeNonSnapshotGenerations = new Map<string, number>();
	/** Latest fleet snapshot sequence that changed each runtime's projected state. */
	const latestFleetRuntimeSnapshotSequences = new Map<string, number>();
	/** Confirmed HTTP setting mutations waiting for the pool's matching SSE snapshot. */
	const pendingRuntimeSettings = new Map<string, PendingRuntimeSettings>();
	/** Latest per-runtime stats request wins when mounted-screen refreshes overlap. */
	const runtimeStatsRequestGenerations = new Map<string, number>();
	let latestFleetRequestGeneration = 0;
	/** Latest inventory request wins, so a slow earlier response cannot regress disk rows. */
	let latestDiskSessionsRequestGeneration = 0;
	/**
	 * A session file is written only once its first assistant message exists, so the
	 * inventory read when a runtime starts (or runs `/new`) usually predates its file.
	 * Track the live message count each inventory read covered, per session file, so an
	 * idle runtime with newer messages and a still-missing file triggers one re-read;
	 * otherwise its original creation date would stay unknown until an unrelated refresh.
	 */
	let diskInventoryLoaded = false;
	let inventoryCoveredMessageCounts = new Map<string, number>();
	let fleetStatsPromise: Promise<void> | undefined;
	let pairingExpiryTimer: ReturnType<typeof setTimeout> | undefined;
	let pairingExpiryTarget: number | undefined;
	let pairingExpiryRetryAttempt = 0;
	/** Runtime keys removed by lifecycle events cannot be revived by an older snapshot. */
	const removedRuntimeKeys = new Set<string>();
	let stopped = false;

	function releaseClosedRoute(previous: Route, next: Route): void {
		const previousKey = routeSessionKey(previous);
		if (!previousKey || previousKey === routeSessionKey(next) || !sessions[previousKey]?.closed) return;
		deleteSessionState(previousKey);
	}

	function syncRouteFromHash(): void {
		const next = parseHash();
		releaseClosedRoute(route(), next);
		setRouteSignal(next);
	}

	window.addEventListener("hashchange", syncRouteFromHash);

	/** `replace` swaps the current history entry, so Back skips a route that only redirects. */
	function navigate(next: Route, options?: { replace?: boolean }): void {
		releaseClosedRoute(route(), next);
		if (options?.replace) window.location.replace(routeToHash(next));
		else window.location.hash = routeToHash(next);
	}

	function currentRevision(key: string): number {
		return revisions[key] ?? 0;
	}

	function currentHydrationGeneration(key: string): number {
		return hydrationGenerations.get(key) ?? 0;
	}

	function currentTaskRevision(key: string): number {
		return taskRevisions.get(key) ?? 0;
	}

	function bumpTaskRevision(key: string): void {
		taskRevisions.set(key, currentTaskRevision(key) + 1);
	}

	function bumpHydrationGeneration(key: string): void {
		hydrationGenerations.set(key, currentHydrationGeneration(key) + 1);
	}

	function captureHydrationGuard(key: string): HydrationGuardToken {
		return {
			revision: currentRevision(key),
			generation: currentHydrationGeneration(key),
			epoch: hydrationEpoch,
		};
	}

	function hydrationIdentityMatches(key: string, guard: HydrationGuardToken): boolean {
		return currentHydrationGeneration(key) === guard.generation && hydrationEpoch === guard.epoch;
	}

	function hydrationGuardMatches(key: string, guard: HydrationGuardToken): boolean {
		return currentRevision(key) === guard.revision && hydrationIdentityMatches(key, guard);
	}

	function clearHydrationTransaction(key: string, pending?: PendingHydration): void {
		if (pending && pendingHydrations.get(key) !== pending) return;
		pendingHydrations.delete(key);
		if (pending) {
			pending.queued = [];
			pending.queuedBytes = 0;
		}
	}

	function bumpRevision(key: string): void {
		setRevisions(key, currentRevision(key) + 1);
	}

	function ensureSession(key: string): void {
		if (!sessions[key]) setSessions(key, createSessionViewState(key));
	}

	function mutateSession(key: string, mutator: (session: SessionViewState) => void): void {
		ensureSession(key);
		setSessions(key, produce(mutator));
		bumpRevision(key);
	}

	function deleteSessionState(key: string): void {
		clearHydrationTransaction(key);
		bumpHydrationGeneration(key);
		taskRevisions.delete(key);
		setSessions(key, undefined!);
		setRevisions(key, undefined!);
		evictComposerMemory(key);
	}

	function routedSessionKey(): string | undefined {
		return routeSessionKey(parseHash());
	}

	function pushNotice(text: string, tone: Toast["tone"] = "info"): void {
		noticeCounter -= 1;
		setNotices((current) => [...current, { id: noticeCounter, text, tone }].slice(-MAX_NOTICES));
	}

	function clearPairingExpiryTimer(): void {
		if (pairingExpiryTimer !== undefined) clearTimeout(pairingExpiryTimer);
		pairingExpiryTimer = undefined;
		pairingExpiryTarget = undefined;
		pairingExpiryRetryAttempt = 0;
	}

	function armPairingExpiryCheck(target: number): void {
		if (stopped || pairingExpiryTarget !== target) return;
		const remaining = target - Date.now();
		if (remaining <= 0) {
			pairingExpiryTimer = undefined;
			void refreshAuthStatus(target);
			return;
		}
		pairingExpiryTimer = setTimeout(() => armPairingExpiryCheck(target), Math.min(remaining, MAX_TIMER_DELAY_MS));
	}

	function schedulePairingExpiryCheck(checkAt: string | undefined): void {
		clearPairingExpiryTimer();
		if (!checkAt) return;
		const target = Date.parse(checkAt);
		if (!Number.isFinite(target)) {
			pushNotice("Dashboard returned an invalid pairing-expiry check time", "error");
			return;
		}
		pairingExpiryTarget = target;
		armPairingExpiryCheck(target);
	}

	function schedulePairingExpiryRetry(target: number): void {
		if (stopped || pairingExpiryTarget !== target) return;
		pairingExpiryRetryAttempt += 1;
		const exponent = Math.min(10, pairingExpiryRetryAttempt - 1);
		const delay = Math.min(PAIRING_EXPIRY_RETRY_MAX_MS, PAIRING_EXPIRY_RETRY_BASE_MS * 2 ** exponent);
		pairingExpiryTimer = setTimeout(() => {
			pairingExpiryTimer = undefined;
			if (!stopped && pairingExpiryTarget === target) void refreshAuthStatus(target);
		}, delay);
	}

	function showPairingExpiryWarning(status: AuthStatusResponse): void {
		if (!status.pairingExpiryWarning) return;
		pushNotice(
			`This device pairing expires on ${status.pairingExpiryWarning.expiresAt.slice(0, 10)}. Re-pair before then to avoid losing remote access.`,
			"warning",
		);
	}

	function applyAuthStatus(status: AuthStatusResponse): void {
		setAuth(status);
		showPairingExpiryWarning(status);
		schedulePairingExpiryCheck(status.pairingExpiryCheckAt);
	}

	async function refreshAuthStatus(target: number): Promise<void> {
		try {
			const status = await api.auth();
			if (stopped) return;
			if (pairingExpiryTarget !== target) {
				// A foreground/reconnect check may supersede this timer while its
				// request is in flight. Its scheduling metadata is stale, but an
				// atomically claimed warning must still be presented.
				showPairingExpiryWarning(status);
				return;
			}
			const nextTarget = status.pairingExpiryCheckAt ? Date.parse(status.pairingExpiryCheckAt) : undefined;
			if (nextTarget === target && target <= Date.now()) {
				// The browser clock may be ahead of the server. Repeating the same
				// already-due target immediately would spin on /api/auth, so retain
				// the target and use the bounded retry schedule.
				setAuth(status);
				showPairingExpiryWarning(status);
				schedulePairingExpiryRetry(target);
				return;
			}
			applyAuthStatus(status);
		} catch (err: any) {
			if (stopped || pairingExpiryTarget !== target) return;
			if (err?.status === 401 || err?.status === 403) {
				clearPairingExpiryTimer();
				setAuth({
					mode: "remote",
					needsPairing: err?.body?.needsPairing ?? false,
					identity: err?.body?.identity,
					error: err?.message,
				});
				navigate({ screen: "pairing" });
				return;
			}
			if (pairingExpiryRetryAttempt === 0) {
				pushNotice(`Could not check pairing expiry: ${err instanceof Error ? err.message : String(err)}`, "error");
			}
			schedulePairingExpiryRetry(target);
		}
	}

	function currentFleetRuntimeStateGeneration(key: string): number {
		return fleetRuntimeStateGenerations.get(key) ?? 0;
	}

	function bumpChangedFleetRuntimeStates(
		previous: RuntimeInfoDto[],
		next: RuntimeInfoDto[],
		snapshotSequence?: number,
	): void {
		const previousStates = new Map(previous.map((runtime) => [runtime.key, JSON.stringify(runtime.state)]));
		const nextStates = new Map(next.map((runtime) => [runtime.key, JSON.stringify(runtime.state)]));
		for (const key of new Set([...previousStates.keys(), ...nextStates.keys()])) {
			if (previousStates.get(key) === nextStates.get(key)) continue;
			const generation = currentFleetRuntimeStateGeneration(key) + 1;
			fleetRuntimeStateGenerations.set(key, generation);
			if (snapshotSequence === undefined) {
				latestFleetRuntimeNonSnapshotGenerations.set(key, generation);
			} else {
				latestFleetRuntimeSnapshotSequences.set(
					key,
					Math.max(latestFleetRuntimeSnapshotSequences.get(key) ?? -1, snapshotSequence),
				);
			}
		}
	}

	function mutateFleet(mutator: (current: FleetDto) => FleetDto, snapshotSequence?: number): void {
		setFleet((current) => {
			const next = mutator(current);
			fleetMutationGeneration += 1;
			// Hydrate only writes RuntimeInfoDto.state. Comparing serialized DTOs
			// automatically follows future state fields while ignoring disk-only and
			// unrelated-runtime mutations.
			bumpChangedFleetRuntimeStates(current.runtimes, next.runtimes, snapshotSequence);
			return next;
		});
	}

	function replaceFleet(next: FleetDto): void {
		removedRuntimeKeys.clear();
		pendingRuntimeSettings.clear();
		runtimeStatsRequestGenerations.clear();
		mutateFleet(() => next);
	}

	function reconcilePendingRuntimeSettings(
		runtime: FleetRuntimeSnapshotDto,
		previous: RuntimeInfoDto | undefined,
	): SessionStateDto {
		const pending = pendingRuntimeSettings.get(runtime.key);
		if (!pending) return runtime.state;
		const state = { ...runtime.state };
		const settingsRevision = runtime.settingsRevision ?? 0;
		if (pending.model) {
			if (settingsRevision >= pending.model.settingsRevision) delete pending.model;
			else state.model = previous?.state.model ?? pending.model.value;
		}
		if (pending.thinkingLevel) {
			if (settingsRevision >= pending.thinkingLevel.settingsRevision) delete pending.thinkingLevel;
			else state.thinkingLevel = previous?.state.thinkingLevel ?? pending.thinkingLevel.value;
		}
		if (pending.availableThinkingLevels) {
			if (settingsRevision >= pending.availableThinkingLevels.settingsRevision)
				delete pending.availableThinkingLevels;
			else {
				state.availableThinkingLevels =
					previous?.state.availableThinkingLevels ?? pending.availableThinkingLevels.value;
			}
		}
		if (
			pending.model === undefined &&
			pending.thinkingLevel === undefined &&
			pending.availableThinkingLevels === undefined
		) {
			pendingRuntimeSettings.delete(runtime.key);
		}
		return state;
	}

	/**
	 * Fleet SSE frames intentionally omit REST-enriched card fields. Preserve
	 * those values, plus monotonic message/context data, while replacing the
	 * event-derived runtime membership as one Solid signal update.
	 */
	function applyFleetSnapshot(runtimes: FleetRuntimeSnapshotDto[], sequence: number): void {
		const nextKeys = new Set(
			runtimes.filter((runtime) => !removedRuntimeKeys.has(runtime.key)).map((runtime) => runtime.key),
		);
		const membershipChanged =
			nextKeys.size !== fleet().runtimes.length || fleet().runtimes.some((runtime) => !nextKeys.has(runtime.key));
		mutateFleet((current) => {
			const existing = new Map(current.runtimes.map((runtime) => [runtime.key, runtime]));
			return {
				...current,
				runtimes: runtimes
					.filter((runtime) => !removedRuntimeKeys.has(runtime.key))
					.map((runtime): RuntimeInfoDto => {
						const previous = existing.get(runtime.key);
						return {
							...runtime,
							state: {
								...reconcilePendingRuntimeSettings(runtime, previous),
								// Context usage is refreshed through the slower authoritative stats
								// path. Message count belongs to this sequenced snapshot and may
								// legitimately decrease after a fork/rewind.
								contextUsage: previous?.state.contextUsage ?? runtime.state.contextUsage,
							},
							...(previous?.stats === undefined ? {} : { stats: previous.stats }),
							...(previous?.lastAssistantText === undefined
								? {}
								: { lastAssistantText: previous.lastAssistantText }),
						};
					}),
			};
		}, sequence);
		if (membershipChanged || liveSessionFileAwaitsInventory()) void refreshDiskSessions().catch(() => {});
	}

	function liveSessionFileMessageCounts(): Map<string, number> {
		const counts = new Map<string, number>();
		for (const { state } of fleet().runtimes) {
			if (state.sessionFile) counts.set(state.sessionFile, state.messageCount);
		}
		return counts;
	}

	/** True when an idle live session has messages newer than the inventory read that missed its file. */
	function liveSessionFileAwaitsInventory(): boolean {
		if (!diskInventoryLoaded) return false;
		const current = fleet();
		const indexed = new Set(current.diskSessions.map((session) => session.path));
		return current.runtimes.some(
			({ state }) =>
				state.sessionFile !== undefined &&
				!state.isStreaming &&
				!indexed.has(state.sessionFile) &&
				state.messageCount > (inventoryCoveredMessageCounts.get(state.sessionFile) ?? 0),
		);
	}

	function sessionRuntime(key: string): SessionRuntime | undefined {
		return findSessionRuntime(key, sessions, fleet());
	}

	/** Automation runtimes are not Fleet members; their Session keeps the runtime metadata instead. */
	function rememberAutomationRuntime({ key, cwd, state, settingsRevision, automationRole }: SessionRuntime): void {
		mutateSession(key, (session) => {
			session.automationRuntime = { key, cwd, state, settingsRevision, ...(automationRole && { automationRole }) };
		});
	}

	function restoreAutomationRuntime(runtime: SessionRuntime | undefined): void {
		if (!runtime) return;
		const previous = sessions[runtime.key]?.automationRuntime;
		// A delayed hydrate must not revert a model or thinking change the host already confirmed.
		if (previous && (previous.settingsRevision ?? 0) > (runtime.settingsRevision ?? 0)) return;
		rememberAutomationRuntime(runtime);
	}

	function hydratedAutomationRuntime(snapshot: ActiveRuntimeSnapshotDto): SessionRuntime | undefined {
		return snapshot.automationRuntime && { key: snapshot.key, state: snapshot.state, ...snapshot.automationRuntime };
	}

	function retainClosedSession(key: string, runtime?: SessionRuntime): void {
		clearHydrationTransaction(key);
		bumpHydrationGeneration(key);
		const runtimeSessionFile = runtime?.state.sessionFile;
		const historicalCwd = runtimeSessionFile
			? fleet().diskSessions.find((candidate) => candidate.path === runtimeSessionFile)?.cwd
			: undefined;
		mutateSession(key, (session) => {
			const previous = session.closed;
			const automationRole = session.automationRuntime?.automationRole ?? previous?.automationRole;
			const isSetup = (!!session.automationRuntime && !automationRole) || previous?.automationSetup;
			delete session.automationRuntime;
			session.closed = {
				...(isSetup ? { automationSetup: true } : {}),
				...(automationRole && { automationRole }),
				...(runtime?.cwd || previous?.cwd ? { cwd: previous?.cwd ?? runtime?.cwd } : {}),
				...(historicalCwd || previous?.historicalCwd
					? { historicalCwd: previous?.historicalCwd ?? historicalCwd }
					: {}),
				...(runtime?.state.sessionFile || previous?.sessionFile
					? { sessionFile: previous?.sessionFile ?? runtime?.state.sessionFile }
					: {}),
				...(previous?.bannerDismissed ? { bannerDismissed: true } : {}),
				...(previous?.resuming ? { resuming: true } : {}),
				...(previous?.resumeError ? { resumeError: previous.resumeError } : {}),
			};
			session.streaming = false;
			session.compacting = false;
			session.workingSince = undefined;
			session.workingText = undefined;
			session.statusEntries = session.statusEntries.filter(
				(entry) => entry.key !== "retry" && entry.key !== "paused" && entry.key !== "compaction",
			);
			session.suggestedCommand = undefined;
			session.uiRequests = [];
			for (const subagent of Object.values(session.subagents)) subagent.streaming = false;
			updateAttention(session);
		});
	}

	/** Apply the same idempotent local transition for SSE and directly confirmed stops. */
	function removeRuntime(key: string, capturedRuntime?: SessionRuntime, refreshInventory = true): Promise<void> {
		const runtime = capturedRuntime ?? sessionRuntime(key);
		const alreadyRemoved = removedRuntimeKeys.has(key);
		removedRuntimeKeys.add(key);
		pendingRuntimeSettings.delete(key);
		runtimeStatsRequestGenerations.delete(key);
		if (!alreadyRemoved) {
			// Bump even when the card was not rendered: an older full response must
			// still be unable to resurrect a just-removed runtime.
			mutateFleet((current) => ({
				...current,
				runtimes: current.runtimes.filter((candidate) => candidate.key !== key),
			}));
		}

		if (routedSessionKey() === key) retainClosedSession(key, runtime);
		else deleteSessionState(key);

		// A directly confirmed stop may be followed by its SSE echo. Keep the
		// transition idempotent so that echo does not trigger a duplicate scan.
		return alreadyRemoved || !refreshInventory ? Promise.resolve() : refreshDiskSessions();
	}

	async function stopRuntime(key: string): Promise<void> {
		const capturedRuntime = sessionRuntime(key);
		try {
			await api.stopRuntime(key);
		} catch (error) {
			// The SSE removal may win the race with the DELETE response. In that case
			// the close succeeded and the late transport error must not replace it.
			if (removedRuntimeKeys.has(key)) return;
			throw error;
		}
		await removeRuntime(key, capturedRuntime);
	}

	function dismissStatusBanner(key: string, id: number): void {
		if (!sessions[key]?.statusEntries.some((entry) => entry.id === id)) return;
		mutateSession(key, (session) => {
			const entry = session.statusEntries.find((candidate) => candidate.id === id);
			if (entry) entry.dismissed = true;
		});
	}

	function dismissClosedBanner(key: string): void {
		if (!sessions[key]?.closed) return;
		mutateSession(key, (session) => {
			if (session.closed) session.closed.bannerDismissed = true;
		});
	}

	async function resumeClosedSession(key: string, cwdOverride?: string): Promise<void> {
		const closed = sessions[key]?.closed;
		if (!closed || closed.resuming) return;
		const cwd = cwdOverride ?? closed.cwd;
		if (!cwd || !closed.sessionFile) {
			mutateSession(key, (session) => {
				if (session.closed) session.closed.resumeError = "This closed session has no captured resume path.";
			});
			return;
		}
		const sessionFile = closed.sessionFile;
		mutateSession(key, (session) => {
			if (!session.closed) return;
			session.closed.resuming = true;
			session.closed.resumeError = undefined;
		});
		let runtime: RuntimeInfoDto;
		try {
			runtime = closed.automationSetup
				? await api.resumeAutomationSetup(key, cwd)
				: await api.createRuntime(cwd, { sessionPath: sessionFile });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!sessions[key]?.closed) return;
			mutateSession(key, (session) => {
				if (!session.closed) return;
				session.closed.resuming = false;
				session.closed.resumeError = message;
				session.closed.bannerDismissed = false;
			});
			return;
		}
		if (closed.automationSetup) {
			rememberAutomationRuntime(runtime);
			navigate({ screen: "session", key: runtime.key, automationSetup: true });
			return;
		}
		upsertRuntime(runtime);
		// The runtime is authoritative. Do not hold navigation behind the secondary
		// disk inventory scan; that failure is independently exposed as fleetError.
		void refreshDiskSessions().catch(() => {});
		navigate({ screen: "session", key: runtime.key });
	}

	function refreshFleet(): Promise<boolean> {
		const requestGeneration = ++latestFleetRequestGeneration;
		const mutationAtRequest = fleetMutationGeneration;
		const coveredAtRequest = liveSessionFileMessageCounts();
		return api.fleet().then(
			(next) => {
				if (requestGeneration !== latestFleetRequestGeneration || mutationAtRequest !== fleetMutationGeneration) {
					return next.diskSessionsComplete !== false;
				}
				replaceFleet(next);
				setFleetError(undefined);
				if (next.diskSessionsComplete !== false) {
					diskInventoryLoaded = true;
					inventoryCoveredMessageCounts = coveredAtRequest;
				}
				return next.diskSessionsComplete !== false;
			},
			(err) => {
				if (requestGeneration === latestFleetRequestGeneration && mutationAtRequest === fleetMutationGeneration) {
					setFleetError(err instanceof Error ? err.message : String(err));
				}
				throw err;
			},
		);
	}

	function refreshDiskSessions(): Promise<void> {
		const requestGeneration = ++latestDiskSessionsRequestGeneration;
		// Claimed at request time: an in-flight read already covers these messages, so
		// later snapshots must not stack duplicate scans while it is pending.
		inventoryCoveredMessageCounts = liveSessionFileMessageCounts();
		return api.sessions().then(
			(inventory) => {
				if (requestGeneration !== latestDiskSessionsRequestGeneration) return;
				mutateFleet((current) => ({ ...current, diskSessions: inventory.sessions }));
				diskInventoryLoaded = true;
				setFleetError(undefined);
			},
			(err) => {
				if (requestGeneration === latestDiskSessionsRequestGeneration) {
					setFleetError(err instanceof Error ? err.message : String(err));
				}
				throw err;
			},
		);
	}

	/** Insert or replace one authoritative runtime without requiring a fleet read. */
	function upsertRuntime(runtime: RuntimeInfoDto): void {
		removedRuntimeKeys.delete(runtime.key);
		mutateFleet((current) => {
			const index = current.runtimes.findIndex((existing) => existing.key === runtime.key);
			if (index === -1) return { ...current, runtimes: [...current.runtimes, runtime] };
			const runtimes = [...current.runtimes];
			runtimes[index] = runtime;
			return { ...current, runtimes };
		});
	}

	/** Apply the runtime state from an atomic hydrate, including legitimate rewinds. */
	function setHydratedRuntimeState(
		key: string,
		state: RuntimeInfoDto["state"],
		generationAtHydrate: number | undefined,
		barrierSequence: number,
	): void {
		// SessionScreen can hydrate while start()'s initial fleet request is still
		// pending. A no-op patch must not invalidate that authoritative first load.
		if (!fleet().runtimes.some((runtime) => runtime.key === key)) return;
		// State-changing snapshots at/before the barrier are older than the
		// hydrate baseline and therefore must not suppress it. Any non-snapshot
		// mutation after the request started remains newer even if a later
		// pre-barrier snapshot also changed the runtime.
		if (generationAtHydrate !== undefined) {
			const currentGeneration = currentFleetRuntimeStateGeneration(key);
			if (currentGeneration !== generationAtHydrate) {
				const latestNonSnapshotGeneration = latestFleetRuntimeNonSnapshotGenerations.get(key) ?? 0;
				const latestSnapshotSequence = latestFleetRuntimeSnapshotSequences.get(key);
				if (
					latestNonSnapshotGeneration > generationAtHydrate ||
					latestSnapshotSequence === undefined ||
					latestSnapshotSequence > barrierSequence
				) {
					return;
				}
			}
		}
		mutateFleet((current) => ({
			...current,
			runtimes: current.runtimes.map((runtime) => (runtime.key === key ? { ...runtime, state } : runtime)),
		}));
	}

	/** Setup and ordinary Session controls apply exactly the state returned by the same RPC mutation. */
	function applyConfirmedSettings(key: string, patch: Partial<SessionStateDto>, revision: number): void {
		const setup = sessions[key]?.automationRuntime;
		if (setup) {
			if ((setup.settingsRevision ?? 0) < revision)
				rememberAutomationRuntime({ ...setup, state: { ...setup.state, ...patch }, settingsRevision: revision });
			return;
		}
		mutateFleet((current) => ({
			...current,
			runtimes: current.runtimes.map((candidate) =>
				candidate.key === key ? { ...candidate, state: { ...candidate.state, ...patch } } : candidate,
			),
		}));
	}

	/** Patch model and model-aware thinking state until a snapshot reaches this confirmed mutation's revision. */
	function setRuntimeModel(
		key: string,
		result: {
			model: { provider: string; id: string };
			thinkingLevel: string;
			availableThinkingLevels: string[];
			settingsRevision: number;
		},
	): void {
		const runtime = fleet().runtimes.find((candidate) => candidate.key === key);
		const pending = pendingRuntimeSettings.get(key) ?? {};
		if ((runtime?.settingsRevision ?? 0) >= result.settingsRevision) {
			delete pending.model;
			delete pending.thinkingLevel;
			delete pending.availableThinkingLevels;
		} else {
			pending.model = { value: result.model, settingsRevision: result.settingsRevision };
			pending.thinkingLevel = { value: result.thinkingLevel, settingsRevision: result.settingsRevision };
			pending.availableThinkingLevels = {
				value: [...result.availableThinkingLevels],
				settingsRevision: result.settingsRevision,
			};
		}
		if (
			pending.model === undefined &&
			pending.thinkingLevel === undefined &&
			pending.availableThinkingLevels === undefined
		) {
			pendingRuntimeSettings.delete(key);
		} else {
			pendingRuntimeSettings.set(key, pending);
		}
		if ((runtime?.settingsRevision ?? 0) >= result.settingsRevision) return;
		const { settingsRevision, ...patch } = result;
		applyConfirmedSettings(key, patch, settingsRevision);
	}

	/** Patch thinking state until a snapshot reaches this confirmed mutation's revision. */
	function setRuntimeThinkingLevel(key: string, thinkingLevel: string, settingsRevision: number): void {
		const runtime = fleet().runtimes.find((candidate) => candidate.key === key);
		const pending = pendingRuntimeSettings.get(key) ?? {};
		if ((runtime?.settingsRevision ?? 0) >= settingsRevision) delete pending.thinkingLevel;
		else pending.thinkingLevel = { value: thinkingLevel, settingsRevision };
		if (
			pending.model === undefined &&
			pending.thinkingLevel === undefined &&
			pending.availableThinkingLevels === undefined
		) {
			pendingRuntimeSettings.delete(key);
		} else {
			pendingRuntimeSettings.set(key, pending);
		}
		if ((runtime?.settingsRevision ?? 0) >= settingsRevision) return;
		applyConfirmedSettings(key, { thinkingLevel }, settingsRevision);
	}

	function mergeRuntimeStats(
		runtime: RuntimeInfoDto,
		stats: SessionStatsDto,
		liveStateRaced: boolean,
	): RuntimeInfoDto {
		return {
			...runtime,
			state: {
				...runtime.state,
				...(stats.contextUsage === undefined ? {} : { contextUsage: stats.contextUsage }),
				// Stats is authoritative unless a newer same-runtime state mutation
				// landed while it was in flight. Preserve that newer count exactly:
				// it may have legitimately decreased after a fork or rewind.
				messageCount: liveStateRaced ? runtime.state.messageCount : stats.totalMessages,
			},
			stats: { tokensTotal: stats.tokens.total, cost: stats.cost, subagentCost: stats.subagentCost },
		};
	}

	async function refreshRuntimeStats(key: string, signal?: AbortSignal): Promise<SessionStatsDto> {
		const requestGeneration = (runtimeStatsRequestGenerations.get(key) ?? 0) + 1;
		runtimeStatsRequestGenerations.set(key, requestGeneration);
		const stateGenerationAtRequest = currentFleetRuntimeStateGeneration(key);
		const stats = await api.stats(key, signal);
		if (
			runtimeStatsRequestGenerations.get(key) !== requestGeneration ||
			!fleet().runtimes.some((runtime) => runtime.key === key)
		) {
			return stats;
		}
		mutateFleet((current) => ({
			...current,
			runtimes: current.runtimes.map((runtime) =>
				runtime.key === key
					? mergeRuntimeStats(runtime, stats, currentFleetRuntimeStateGeneration(key) !== stateGenerationAtRequest)
					: runtime,
			),
		}));
		return stats;
	}

	function fetchFleetRuntimeStats(key: string): Promise<SessionStatsDto> {
		const controller = new AbortController();
		let timeout: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<never>((_resolve, reject) => {
			timeout = setTimeout(() => {
				const error = new Error(
					`Stats request for runtime ${key} timed out after ${FLEET_STATS_REQUEST_TIMEOUT_MS} ms`,
				);
				// Settle the explicit timeout first so an abort-aware fetch cannot replace
				// the useful timeout diagnostic with a generic AbortError.
				reject(error);
				controller.abort(error);
			}, FLEET_STATS_REQUEST_TIMEOUT_MS);
		});
		return Promise.race([api.stats(key, controller.signal), timedOut]).finally(() => {
			if (timeout !== undefined) clearTimeout(timeout);
		});
	}

	function refreshFleetStats(): Promise<void> {
		if (fleetStatsPromise) return fleetStatsPromise;
		const keys = fleet().runtimes.map((runtime) => runtime.key);
		const stateGenerationsAtRequest = new Map(keys.map((key) => [key, currentFleetRuntimeStateGeneration(key)]));
		const requests = keys.map((key) => fetchFleetRuntimeStats(key));
		const promise = Promise.allSettled(requests)
			.then((results) => {
				const successful = new Map<string, SessionStatsDto>();
				const failures: string[] = [];
				for (const [index, result] of results.entries()) {
					if (result.status === "fulfilled") successful.set(keys[index], result.value);
					else failures.push(result.reason instanceof Error ? result.reason.message : String(result.reason));
				}
				if (successful.size > 0) {
					// Re-read membership and each target runtime's freshness at application
					// time. Unrelated disk/runtime mutations must not hide a legitimate
					// authoritative decrease after a fork or rewind.
					mutateFleet((current) => ({
						...current,
						runtimes: current.runtimes.map((runtime) => {
							const stats = successful.get(runtime.key);
							const generationAtRequest = stateGenerationsAtRequest.get(runtime.key);
							const liveStateRaced =
								generationAtRequest === undefined ||
								currentFleetRuntimeStateGeneration(runtime.key) !== generationAtRequest;
							return stats ? mergeRuntimeStats(runtime, stats, liveStateRaced) : runtime;
						}),
					}));
				}
				setFleetStatsError(failures.length > 0 ? failures.join("; ") : undefined);
			})
			.finally(() => {
				if (fleetStatsPromise === promise) fleetStatsPromise = undefined;
			});
		fleetStatsPromise = promise;
		return promise;
	}

	function encodedEnvelopeBytes(envelope: EventEnvelope): number {
		return textEncoder.encode(JSON.stringify(envelope)).byteLength;
	}

	function clearPendingQueue(pending: PendingResync): void {
		pending.queued = [];
		pending.queuedBytes = 0;
	}

	function clearResyncRetry(): void {
		if (resyncRetryTimer !== undefined) clearTimeout(resyncRetryTimer);
		resyncRetryTimer = undefined;
	}

	function resyncRetryDelay(): number {
		return Math.min(RESYNC_RETRY_MAX_MS, RESYNC_RETRY_BASE_MS * 2 ** Math.max(0, resyncRetryAttempt - 1));
	}

	function scheduleResyncRetry(): void {
		if (stopped || resyncRetryTimer !== undefined) return;
		resyncRetryAttempt += 1;
		const delay = resyncRetryDelay();
		setResyncing(false);
		if (!resyncRetryPreviousConnection) resyncRetryPreviousConnection = connection();
		setConnection((current) => {
			if (current.state === "auth_failed") return current;
			resyncRetryOwnsConnectionStatus = true;
			return {
				...current,
				state: "retrying",
				attempt: Math.max(current.attempt, resyncRetryAttempt),
				retryDelayMs: delay,
				retryAt: Date.now() + delay,
			};
		});
		resyncRetryTimer = setTimeout(() => {
			resyncRetryTimer = undefined;
			void beginResync();
		}, delay);
	}

	function restoreConnectionAfterResyncRetry(): void {
		const previous = resyncRetryPreviousConnection;
		const ownsConnectionStatus = resyncRetryOwnsConnectionStatus;
		resyncRetryPreviousConnection = undefined;
		resyncRetryOwnsConnectionStatus = false;
		if (!ownsConnectionStatus || previous?.state !== "connected" || connection().state !== "retrying") return;
		setConnection({ state: "connected", attempt: previous.attempt, lastAppliedSeq: previous.lastAppliedSeq });
	}

	function applyEnvelope(envelope: EventEnvelope): void {
		const type = envelope.event?.type as string | undefined;
		if (type === "fleet_snapshot") {
			// This is a global event (key=""). It updates cards only and must never
			// create a synthetic session reducer entry under the empty key.
			applyFleetSnapshot((envelope.event as unknown as FleetSnapshotEventDto).runtimes, envelope.seq);
		} else if (type === "disk_sessions_changed") {
			// A delete in another dashboard client should converge without bringing
			// back the expensive full fleet endpoint.
			void refreshDiskSessions().catch(() => {});
		} else if (type === "runtime_removed") {
			if (envelope.key) void removeRuntime(envelope.key).catch(() => {});
		} else if (envelope.key) {
			mutateSession(envelope.key, (session) => applySessionEvent(session, envelope.event));
			if (type === "tasks_update") bumpTaskRevision(envelope.key);
		}
	}

	function hydrateSnapshot(active: ActiveRuntimeSnapshotDto): void {
		const subagent = active.subagent;
		mutateSession(active.key, (session) => {
			const messages = active.messages as any[];
			session.closed = undefined;
			session.entries = messagesToEntries(messages);
			session.tasks = (active.state.tasks ?? []).map((task) => ({ ...task }));
			session.streaming = active.state.isStreaming;
			session.compacting = active.state.isCompacting;
			session.sessionName = active.state.sessionName;
			session.model = active.state.model?.id;
			session.contextUsage = active.state.contextUsage;
			// Restore blocking dialogs from the same authoritative RPC boundary as
			// transcript/state. Other transient affordances are still cleared until
			// post-barrier replay applies newer events below.
			session.uiRequests = (active.pendingExtensionUiRequests ?? [])
				.map((request) => extensionUiRequestFromEvent(request))
				.filter((request) => request !== undefined);
			session.statusEntries = [];
			session.suggestedCommand = undefined;
			session.lastError = undefined;
			session.widgets = { above: [], below: [] };
			session.toasts = [];
			session.title = undefined;
			session.composerPrefill = undefined;
			restoreSnapshotOutcomeState(session, messages, active.state);
			if (session.streaming) {
				// The snapshot has no current-tool label or turn start time. Reset
				// both rather than preserving stale pre-gap working metadata.
				session.workingSince = Date.now();
				session.workingText = "working";
			} else {
				session.workingSince = undefined;
				session.workingText = undefined;
			}
			session.backgroundAgents = Object.fromEntries(active.backgroundAgents.map((agent) => [agent.agentId, agent]));
			capBackgroundAgents(session);
			if (subagent) {
				// The parent registry is captured after the subagent transcript, so it
				// is authoritative when it contains this agent.
				const agent =
					active.backgroundAgents.find((parentAgent) => parentAgent.agentId === subagent.agentId) ??
					subagent.agent;
				session.backgroundAgents[subagent.agentId] = agent;
				session.subagents[subagent.agentId] = {
					agentId: subagent.agentId,
					entries: messagesToEntries(subagent.messages as any[]),
					streaming: agent.status === "running",
				};
			}
			updateAttention(session);
		});
		bumpTaskRevision(active.key);
	}

	function finishResync(pending: PendingResync, snapshot: Awaited<ReturnType<typeof api.resync>>): void {
		if (pendingResync !== pending || pending.state !== "active" || pending.barrierSeq === undefined) return;
		clearResyncRetry();
		resyncRetryAttempt = 0;
		restoreConnectionAfterResyncRetry();
		const barrierSeq = pending.barrierSeq;
		authoritativeBarrierSeq = barrierSeq;
		const activeRouteKey = routedSessionKey();
		const previousRuntime = activeRouteKey ? sessionRuntime(activeRouteKey) : undefined;
		replaceFleet(snapshot.fleet);
		setFleetError(undefined);
		if (snapshot.active) {
			hydrateSnapshot(snapshot.active);
			restoreAutomationRuntime(hydratedAutomationRuntime(snapshot.active));
		} else if (activeRouteKey) {
			// The authoritative resync Fleet already includes disk inventory and
			// replaceFleet schedules any membership refresh it needs.
			void removeRuntime(activeRouteKey, previousRuntime, false).catch(() => {});
		}
		// /api/resync's barrierSeq is the parent snapshot ordering point. The
		// subagent disk transcript is captured earlier, so relay its matching child
		// events between that boundary and the parent barrier before normal replay.
		const ordered = [...pending.queued].sort((a, b) => a.seq - b.seq);
		const subagent = snapshot.active?.subagent;
		if (subagent && snapshot.active) {
			for (const envelope of ordered) {
				if (
					envelope.seq > subagent.barrierSeq &&
					envelope.seq <= barrierSeq &&
					envelope.key === snapshot.active.key &&
					envelope.event.type === "background_agent_event" &&
					String(envelope.event.agentId) === subagent.agentId
				) {
					applyEnvelope(envelope);
				}
			}
		}
		for (const envelope of ordered) {
			if (envelope.seq > barrierSeq) applyEnvelope(envelope);
		}
		clearPendingQueue(pending);
		pendingResync = undefined;
		setResyncing(false);
		setResyncError(undefined);
	}

	function beginResync(queueAfterCurrent = false): Promise<void> {
		if (stopped) return Promise.resolve();
		if (resyncPromise) {
			if (queueAfterCurrent || pendingResync?.state === "failed") retryAfterCurrentResync = true;
			return resyncPromise;
		}
		clearResyncRetry();
		const current = route();
		const key = current.screen === "session" || current.screen === "subagent" ? current.key : undefined;
		const agentId = current.screen === "subagent" ? current.agentId : undefined;
		// A failed or overflowed transaction is intentionally discarded. Its queue
		// cannot safely be applied; this request obtains a newer authoritative view.
		const pending: PendingResync = { queued: [], queuedBytes: 0, state: "active", controller: new AbortController() };
		pendingResync = pending;
		// Invalidate pre-barrier REST hydrations without clearing the currently
		// rendered state; the ordered snapshot will replace it only once ready.
		hydrationEpoch += 1;
		for (const [hydrationKey, hydration] of pendingHydrations) {
			clearHydrationTransaction(hydrationKey, hydration);
		}
		setResyncing(true);
		setResyncError(undefined);
		const timeout = setTimeout(() => pending.controller.abort("Dashboard recovery timed out"), RESYNC_TIMEOUT_MS);
		const request = api
			.resync(key, agentId, pending.controller.signal)
			.then((snapshot) => {
				pending.barrierSeq = snapshot.barrierSeq;
				finishResync(pending, snapshot);
			})
			.catch((err) => {
				if (pendingResync !== pending) return;
				pending.state = "failed";
				clearPendingQueue(pending);
				const reason = pending.controller.signal.reason;
				setResyncError(typeof reason === "string" ? reason : err instanceof Error ? err.message : String(err));
				scheduleResyncRetry();
				if (resyncRetryTimer === undefined) setResyncing(false);
			})
			.finally(() => {
				clearTimeout(timeout);
				if (resyncPromise === request) resyncPromise = undefined;
				if (!stopped && retryAfterCurrentResync) {
					retryAfterCurrentResync = false;
					void beginResync();
				}
			});
		resyncPromise = request;
		return request;
	}

	function retryResync(): Promise<void> {
		return beginResync(true);
	}

	function handleEnvelope(envelope: EventEnvelope): void {
		const type = envelope.event?.type as string | undefined;
		if (type === "dashboard_resync") {
			// A later barrier may represent another gap beyond the in-flight snapshot.
			// Coalesce it into one sequential follow-up without overlapping requests.
			void beginResync(true);
			return;
		}
		if (pendingResync) {
			if (pendingResync.state === "failed") {
				scheduleResyncRetry();
				throw new Error(
					"Dashboard recovery is failed; refusing to acknowledge live envelope before resync succeeds",
				);
			}
			const envelopeBytes = encodedEnvelopeBytes(envelope);
			if (
				pendingResync.queued.length >= MAX_PENDING_RESYNC_ENVELOPES ||
				pendingResync.queuedBytes + envelopeBytes > MAX_PENDING_RESYNC_BYTES
			) {
				clearPendingQueue(pendingResync);
				pendingResync.state = "failed";
				const message = "Dashboard recovery queue overflowed; waiting for a newer authoritative snapshot";
				setResyncError(message);
				pendingResync.controller.abort(message);
				scheduleResyncRetry();
				if (resyncRetryTimer === undefined) setResyncing(false);
				throw new Error(message);
			}
			// Queue even a lower number while a restart transaction is active: its
			// replacement snapshot may establish a new sequence domain.
			pendingResync.queued.push(envelope);
			pendingResync.queuedBytes += envelopeBytes;
			return;
		}
		if (authoritativeBarrierSeq !== undefined && envelope.seq <= authoritativeBarrierSeq) return;
		const hydration = envelope.key ? pendingHydrations.get(envelope.key) : undefined;
		if (hydration) {
			const envelopeBytes = encodedEnvelopeBytes(envelope);
			if (
				hydration.queued.length >= MAX_PENDING_HYDRATION_ENVELOPES ||
				hydration.queuedBytes + envelopeBytes > MAX_PENDING_HYDRATION_BYTES
			) {
				clearHydrationTransaction(envelope.key, hydration);
				throw new Error(
					`Dashboard hydration queue overflowed for ${envelope.key}; refusing an incomplete snapshot replay`,
				);
			}
			// Render promptly while retaining every frame that may be newer than the
			// HTTP snapshot's explicit barrier for its later atomic replay.
			hydration.queued.push(envelope);
			hydration.queuedBytes += envelopeBytes;
		}
		applyEnvelope(envelope);
	}

	let disconnect: (() => void) | undefined;

	async function start(): Promise<void> {
		stopped = false;
		try {
			applyAuthStatus(await api.auth());
		} catch (err: any) {
			setAuth({
				mode: "remote",
				needsPairing: err?.body?.needsPairing ?? false,
				identity: err?.body?.identity,
				error: err?.message,
			});
			navigate({ screen: "pairing" });
			return;
		}
		const diskSessionsComplete = await refreshFleet().catch(() => false);
		disconnect = connectEvents({
			onEnvelope: handleEnvelope,
			onAuthStatus: applyAuthStatus,
			onStatusChange: (status) => {
				resyncRetryOwnsConnectionStatus = false;
				resyncRetryPreviousConnection = status.state === "connected" ? status : undefined;
				setConnection(status);
			},
			onRecovery: () => {
				// connectEvents has already closed the stale source. The store owns the
				// authoritative snapshot transaction and dashboard_resync envelopes.
				void beginResync();
			},
		});
		// Historical inventory can involve thousands of session files. Load it in
		// the background so live cards and the reconnecting event stream are usable first.
		if (!diskSessionsComplete) void refreshDiskSessions().catch(() => {});
	}

	function stop(): void {
		stopped = true;
		disconnect?.();
		clearPairingExpiryTimer();
		clearResyncRetry();
		resyncRetryPreviousConnection = undefined;
		resyncRetryOwnsConnectionStatus = false;
		retryAfterCurrentResync = false;
		const pending = pendingResync;
		pendingResync = undefined;
		if (pending) clearPendingQueue(pending);
		pending?.controller.abort("Dashboard stopped");
		for (const [key, hydration] of pendingHydrations) clearHydrationTransaction(key, hydration);
	}

	function dismissToast(id: number): void {
		if (notices().some((toast) => toast.id === id)) {
			setNotices((current) => current.filter((toast) => toast.id !== id));
			return;
		}
		for (const [key, session] of Object.entries(sessions)) {
			if (!session.toasts.some((toast) => toast.id === id)) continue;
			mutateSession(key, (draft) => dismissReducerToast(draft, id));
			return;
		}
	}

	/**
	 * Hydrate a session as an atomic snapshot/replay transaction. Live envelopes
	 * still update the screen immediately, then the snapshot replaces its baseline
	 * and only frames after its explicit barrier are replayed.
	 */
	async function hydrateSession(key: string, signal?: AbortSignal): Promise<void> {
		// A newer request supersedes an older one for this key even if both happen
		// to share the same generation.
		clearHydrationTransaction(key);
		// Capture only this runtime's state generation. Unrelated runtime and disk
		// inventory mutations must not suppress this hydrate.
		const generationAtHydrate = currentFleetRuntimeStateGeneration(key);
		const pending: PendingHydration = {
			guard: captureHydrationGuard(key),
			queued: [],
			queuedBytes: 0,
		};
		pendingHydrations.set(key, pending);
		const abortHydration = () => clearHydrationTransaction(key, pending);
		signal?.addEventListener("abort", abortHydration, { once: true });
		if (signal?.aborted) abortHydration();
		try {
			const snapshot = await api.hydrate(key, signal);
			// An aborted hydration (screen unmounted), removed runtime, started
			// resync, overflow, or superseding hydrate must not create phantom state.
			if (
				signal?.aborted ||
				pendingHydrations.get(key) !== pending ||
				!hydrationIdentityMatches(key, pending.guard)
			) {
				return;
			}
			mutateSession(key, (session) => {
				const messages = snapshot.messages as any[];
				session.closed = undefined;
				session.entries = messagesToEntries(messages);
				session.backgroundAgents = Object.fromEntries(
					snapshot.backgroundAgents.map((agent) => [agent.agentId, agent]),
				);
				capBackgroundAgents(session);
				session.streaming = snapshot.state.isStreaming;
				session.compacting = snapshot.state.isCompacting;
				session.tasks = (snapshot.state.tasks ?? []).map((task) => ({ ...task }));
				if (snapshot.state.isStreaming) {
					session.workingSince = Date.now();
					session.workingText = "working";
				} else {
					session.workingSince = undefined;
					session.workingText = undefined;
				}
				// Restore blocking dialogs from the same authoritative RPC boundary as
				// the recovery snapshot path (hydrateSnapshot). Without this a drill-in
				// into a session with a pending ask_user question would silently drop
				// the only answer UI, leaving the agent blocked on an unreachable
				// promise. Post-barrier replay below applies any newer resolve/request.
				session.uiRequests = (snapshot.pendingExtensionUiRequests ?? [])
					.map((request) => extensionUiRequestFromEvent(request))
					.filter((request) => request !== undefined);
				restoreSnapshotOutcomeState(session, messages, snapshot.state);
				updateAttention(session);
			});
			bumpTaskRevision(key);
			// The runtime snapshot is authoritative, including a lower count after a
			// fork or rewind. Preserve card-only enrichment on the surrounding card.
			// Skip if a newer fleet_snapshot mutated the card while the HTTP request
			// was in flight — the live snapshot must win.
			restoreAutomationRuntime(hydratedAutomationRuntime(snapshot));
			setHydratedRuntimeState(key, snapshot.state, generationAtHydrate, snapshot.barrierSeq);
			for (const envelope of [...pending.queued].sort((a, b) => a.seq - b.seq)) {
				if (envelope.seq > snapshot.barrierSeq) applyEnvelope(envelope);
			}
		} finally {
			signal?.removeEventListener("abort", abortHydration);
			clearHydrationTransaction(key, pending);
		}
	}

	/**
	 * Hydrate a subagent transcript from its on-disk session log. Live
	 * `background_agent_event` relays only exist for the page that was open
	 * when they streamed — after a reload this is the only data source.
	 */
	async function hydrateSubagent(key: string, agentId: string, signal?: AbortSignal): Promise<void> {
		const hydrationGuard = captureHydrationGuard(key);
		// Automation roles are not Fleet members. After a reload or from a shared link, learn the
		// parent's role from its runtime too, so an Orchestrator's or Guard's subagents stay
		// read-only even when the subagent has not written its log yet.
		const [parent, transcript] = await Promise.allSettled([
			sessionRuntime(key) ? undefined : api.runtime(key, signal),
			api.subagentMessages(key, agentId, signal),
		]);
		if (signal?.aborted || !hydrationIdentityMatches(key, hydrationGuard)) return;
		// Live events during the requests make the transcript stale, not the parent's role. Decide
		// freshness first: restoring the role is itself a session mutation and bumps the revision.
		const transcriptFresh = hydrationGuardMatches(key, hydrationGuard);
		if (parent.status === "fulfilled" && parent.value?.automationRole) restoreAutomationRuntime(parent.value);
		if (parent.status === "rejected") throw parent.reason;
		if (!transcriptFresh) return;
		if (transcript.status === "rejected") throw transcript.reason;
		const { agent, messages } = transcript.value;
		mutateSession(key, (session) => {
			session.backgroundAgents[agentId] = agent;
			let sub = session.subagents[agentId];
			if (!sub) {
				sub = { agentId, entries: [], streaming: agent.status === "running" };
				session.subagents[agentId] = sub;
			}
			// Never clobber richer live state with an empty disk snapshot.
			if (messages.length > 0) sub.entries = messagesToEntries(messages as any[]);
			sub.streaming = agent.status === "running";
		});
	}

	return {
		sessions,
		/** Per-session revision counters — bump on every applied envelope (autoscroll dependency). */
		revisions,
		route,
		navigate,
		fleet,
		fleetError,
		fleetStatsError,
		refreshFleet,
		refreshDiskSessions,
		refreshFleetStats,
		refreshRuntimeStats,
		removeRuntime,
		stopRuntime,
		resumeClosedSession,
		dismissClosedBanner,
		dismissStatusBanner,
		upsertRuntime,
		rememberAutomationRuntime,
		setRuntimeModel,
		setRuntimeThinkingLevel,
		resyncing,
		resyncError,
		retryResync,
		auth,
		connected,
		connection,
		notices,
		start,
		stop,
		dismissToast,
		/**
		 * Optimistically dismiss an extension UI request (ask/select/confirm/…)
		 * as soon as the user answers, so the dialog disappears
		 * immediately without waiting for a server round-trip or the next
		 * agent_start. Safe to call for an already-removed id (no-op).
		 */
		resolveUiRequest(key: string, id: string): void {
			mutateSession(key, (session) => resolveReducerUiRequest(session, id));
		},
		hydrateSession,
		hydrateSubagent,
	};
}

export type AppStore = ReturnType<typeof createAppStore>;
