import { batch, createMemo, createSignal, Index, type JSX, onCleanup, onMount, Show } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type { AutomationRun } from "../../shared/automation.js";
import type { FleetDto, RuntimeInfoDto, SessionInfoDto, SessionStateDto } from "../../shared/protocol.js";
import { api } from "../api.js";
import { BannerRegion, StatusChip, Topbar } from "../components/common.js";
import { MarkdownBody, Transcript } from "../components/transcript.js";
import { type MessageLike, messagesToEntries, type TranscriptEntry } from "../state/reducer.js";
import { type AppStore, routeToHash } from "../state/store.js";
import { type FleetInventory, FleetScreen } from "./fleet.js";

const POLL_MS = 3000;
const RUN_PREFIX = "run:";

function ErrorBanner(props: { message: string; dismiss: () => void; warning?: boolean }): JSX.Element {
	return (
		<BannerRegion
			banners={
				props.message
					? [
							{
								key: "automation",
								text: props.message,
								tone: props.warning ? "warning" : "error",
								onDismiss: props.dismiss,
							},
						]
					: []
			}
		/>
	);
}

function running(run: AutomationRun): boolean {
	return run.status === "working" || run.status === "reviewing";
}

function runId(key: string): string | undefined {
	return key.startsWith(RUN_PREFIX) ? key.slice(RUN_PREFIX.length) : undefined;
}

function runName(run: AutomationRun): string {
	return run.name ?? run.draft.name;
}

function runRecord(run: AutomationRun, ref: string) {
	return { screen: "automation", runId: run.id, ref } as const;
}

function fallbackRunState(run: AutomationRun): SessionStateDto {
	return {
		sessionId: run.id,
		tasks: [],
		thinkingLevel: "off",
		availableThinkingLevels: [],
		isStreaming: true,
		isCompacting: false,
		steeringMode: "all",
		followUpMode: "all",
		autoCompactionEnabled: false,
		messageCount: 0,
		pendingMessageCount: 0,
	};
}

function buildRunRows(run: AutomationRun, runtime?: RuntimeInfoDto): [SessionInfoDto, RuntimeInfoDto?] {
	const path = `${RUN_PREFIX}${run.id}`;
	const created = new Date(run.startedAt).toISOString();
	const modified = new Date(run.endedAt ?? run.decisions.at(-1)?.at ?? run.startedAt).toISOString();
	const name = runName(run);
	const cwd = run.draft.cwd;
	// A run has multiple transcripts, not a single session message count. Keep a disk row
	// even while live so Fleet can resolve creation by sessionFile and hide it from history.
	const saved: SessionInfoDto = { path, id: run.id, cwd, name, created, modified, firstMessage: "" };
	if (!running(run)) return [saved];
	return [
		saved,
		{
			...runtime,
			key: path,
			cwd,
			createdAt: created,
			lastActivity: runtime?.lastActivity ?? modified,
			needsAttention: !!run.reviewIssue || (runtime?.needsAttention ?? false),
			backgroundAgents: runtime?.backgroundAgents ?? [],
			state: { ...(runtime?.state ?? fallbackRunState(run)), sessionFile: path, sessionName: name },
		},
	];
}

function elapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
	return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

function RunDetails(props: { run: AutomationRun; now: number; children?: JSX.Element }): JSX.Element {
	const href = (ref: string) => routeToHash(runRecord(props.run, ref));
	const latest = () => props.run.decisions.at(-1);
	return (
		<>
			<div class="session-meta">
				<StatusChip
					status={running(props.run) ? "running" : props.run.status === "stopped" ? "idle" : "error"}
					label={props.run.status}
				/>
				<span>
					Elapsed: {elapsed((props.run.endedAt ?? props.now) - props.run.startedAt)} · Compactions:{" "}
					{props.run.compactions} · Guard decisions: {props.run.decisions.length}
				</span>
			</div>
			<Show when={running(props.run) && props.run.reviewIssue}>
				{(issue) => <div class="activity">{issue()}</div>}
			</Show>
			<Show when={latest()}>
				{(decision) => (
					<div class="activity">
						Latest: {decision().action} — {decision().report}
					</div>
				)}
			</Show>
			<div class="session-actions">
				<Show when={props.run.report !== undefined}>
					<a class="btn btn-small" href={href("report")}>
						Final report
					</a>
				</Show>
				<Show when={props.run.workFile}>
					<a class="btn btn-small" href={href("work")}>
						Orchestrator
					</a>
				</Show>
				<Index each={props.run.guardFiles}>
					{(_, index) => (
						<a class="btn btn-small" href={href(`guard-${index}`)}>
							Guard {index + 1}
						</a>
					)}
				</Index>
				<a class="btn btn-small" href={href("setup")}>
					Setup transcript
				</a>
				{props.children}
			</div>
			<Show when={props.run.decisions.length > 0}>
				<details class="automation-decisions">
					<summary>Decision history</summary>
					<ol>
						<Index each={props.run.decisions}>
							{(decision) => (
								<li>
									<strong>{decision().action === "stop" ? "Stop" : "Continue"}</strong> ·{" "}
									<time dateTime={new Date(decision().at).toISOString()}>
										{new Date(decision().at).toLocaleString()}
									</time>
									<MarkdownBody text={decision().report} />
								</li>
							)}
						</Index>
					</ol>
				</details>
			</Show>
		</>
	);
}

function RunAction(props: {
	label: string;
	busyLabel: string;
	primary?: boolean;
	action: () => Promise<void>;
	onError: (message: string) => void;
}): JSX.Element {
	const [busy, setBusy] = createSignal(false);
	async function act() {
		if (busy()) return;
		setBusy(true);
		props.onError("");
		try {
			await props.action();
		} catch (err) {
			props.onError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	}
	return (
		<button
			type="button"
			class="btn btn-small"
			classList={{ "btn-primary": props.primary }}
			disabled={busy()}
			onClick={act}
		>
			{busy() ? props.busyLabel : props.label}
		</button>
	);
}

export function AutomateScreen(props: { store: AppStore }): JSX.Element {
	const [fleet, setFleet] = createStore<FleetDto>({ runtimes: [], diskSessions: [] });
	const [runs, setRuns] = createSignal(new Map<string, AutomationRun>());
	const [runSessions, setRunSessions] = createSignal<Record<string, RuntimeInfoDto>>({});
	const [now, setNow] = createSignal(Date.now());
	const [inventoryError, setInventoryError] = createSignal<string>();
	const [historyIssue, setHistoryIssue] = createSignal<string>();
	const [actionError, setActionError] = createSignal("");
	const [actionWarning, setActionWarning] = createSignal("");
	const [saveIssue, setSaveIssue] = createSignal("");
	// Do not reopen a warning the owner has already acknowledged while its text is unchanged.
	let dismissedSaveIssue: string | undefined;
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let pending: Promise<void> | undefined;
	let queued: Promise<void> | undefined;
	onCleanup(() => {
		controller.abort();
		clearTimeout(timer);
	});

	async function load() {
		try {
			const result = await api.automations(controller.signal);
			if (controller.signal.aborted) return;
			const runtimes = [...(result.setups ?? [])];
			const diskSessions = [...(result.diskSetups ?? [])];
			for (const run of result.runs) {
				const [saved, live] = buildRunRows(run, result.runSessions?.[run.id]);
				diskSessions.push(saved);
				if (live) runtimes.push(live);
			}
			batch(() => {
				setFleet("runtimes", reconcile(runtimes, { key: "key" }));
				setFleet("diskSessions", reconcile(diskSessions, { key: "path" }));
				setRuns(new Map(result.runs.map((run) => [run.id, run])));
				setRunSessions(result.runSessions ?? {});
				setNow(Date.now());
				setHistoryIssue(result.historyIssue);
				setSaveIssue(result.saveIssue === dismissedSaveIssue ? "" : (result.saveIssue ?? ""));
				setInventoryError(undefined);
			});
		} catch (err) {
			if (!controller.signal.aborted) setInventoryError(err instanceof Error ? err.message : String(err));
		}
	}

	function refresh(): Promise<void> {
		clearTimeout(timer);
		if (controller.signal.aborted) return Promise.resolve();
		if (queued) return queued;
		// A poll that started before a mutation may still return the old inventory.
		// Serialize requests, but follow it immediately with a fresh read.
		if (pending) {
			queued = pending.then(() => {
				queued = undefined;
				return refresh();
			});
			return queued;
		}
		pending = load().finally(() => {
			pending = undefined;
			if (!queued && !controller.signal.aborted) timer = setTimeout(() => void refresh(), POLL_MS);
		});
		return pending;
	}
	onMount(() => void refresh());

	function openRuntime(runtime: RuntimeInfoDto): void {
		if (controller.signal.aborted) return;
		props.store.rememberSetupRuntime(runtime);
		props.store.navigate({ screen: "session", key: runtime.key, automationSetup: true });
	}

	const inventory: FleetInventory = {
		state: () => fleet,
		refresh,
		error: () => inventoryError() ?? historyIssue(),
		get banner() {
			return (
				<>
					<ErrorBanner message={actionError()} dismiss={() => setActionError("")} />
					<ErrorBanner message={actionWarning()} dismiss={() => setActionWarning("")} warning />
					<ErrorBanner
						message={saveIssue()}
						dismiss={() => {
							dismissedSaveIssue = saveIssue();
							setSaveIssue("");
						}}
						warning
					/>
				</>
			);
		},
		async create(cwd, firstPrompt) {
			const issue = historyIssue();
			if (issue) throw new Error(issue);
			await api.setupAutomation(cwd, firstPrompt);
		},
		open(runtime) {
			const id = runId(runtime.key);
			if (id === undefined) return openRuntime(runtime);
			const run = runs().get(id);
			if (!run) return;
			const linked = runSessions()[id];
			if (linked?.needsAttention) return openRuntime(linked);
			props.store.navigate(runRecord(run, run.workFile ? "work" : run.report !== undefined ? "report" : "setup"));
		},
		async stop(runtime) {
			const id = runId(runtime.key);
			if (id === undefined) {
				await api.stopRuntime(runtime.key);
			} else {
				const { warning } = await api.stopAutomation(id);
				if (warning) setActionWarning(warning);
			}
		},
		async resume(session, cwd) {
			const id = runId(session.path);
			openRuntime(
				id === undefined
					? await api.resumeInventorySetup(session.id, cwd)
					: await api.resumeSavedAutomationSetup(id, cwd),
			);
		},
		async remove(session) {
			const id = runId(session.path);
			if (id === undefined) await api.deleteInventorySetup(session.id);
			else await api.deleteAutomation(id);
		},
		async rename(session, name) {
			const id = runId(session.path);
			if (id === undefined) await api.renameInventorySetup(session.id, name);
			else await api.renameAutomation(id, name);
		},
		resumeLabel: () => "resume setup",
		deleteText: (session) =>
			runId(session.path) === undefined
				? "Delete this saved setup conversation?"
				: `Delete “${session.name}” and its saved history? The work it produced is not changed.`,
		liveDetails(runtime) {
			const id = runId(runtime.key);
			if (id === undefined) return;
			return (
				<Show when={runs().get(id)}>
					{(run) => (
						<RunDetails run={run()} now={now()}>
							<RunAction
								label="Resume setup"
								busyLabel="Opening setup…"
								action={async () => openRuntime(await api.resumeSavedAutomationSetup(id))}
								onError={setActionError}
							/>
						</RunDetails>
					)}
				</Show>
			);
		},
		savedDetails(session) {
			const id = runId(session.path);
			if (id === undefined) return;
			return (
				<Show when={runs().get(id)}>
					{(run) => (
						<details>
							<summary class="btn btn-small">Run details · {run().status}</summary>
							<RunDetails run={run()} now={now()} />
						</details>
					)}
				</Show>
			);
		},
		savedActions(session) {
			const id = runId(session.path);
			if (id === undefined) return;
			return (
				<RunAction
					label="Relaunch"
					busyLabel="Relaunching…"
					primary
					action={async () => {
						await api.relaunchAutomation(id);
						await refresh();
					}}
					onError={setActionError}
				/>
			);
		},
	};
	return <FleetScreen store={props.store} inventory={inventory} />;
}

/** A saved record never attaches to a runtime, even when its run is still active. */
export function AutomationRecordScreen(props: { store: AppStore; runId: string; record: string }): JSX.Element {
	const [savedEntries, setSavedEntries] = createSignal<TranscriptEntry[]>([]);
	const [partialEntry, setPartialEntry] = createSignal<TranscriptEntry>();
	const entries = createMemo(() => {
		const partial = partialEntry();
		return partial ? [...savedEntries(), partial] : savedEntries();
	});
	const [report, setReport] = createSignal("");
	const [error, setError] = createSignal("");
	const [loading, setLoading] = createSignal(true);
	const controller = new AbortController();
	const transcript = props.record !== "report";
	let timer: ReturnType<typeof setTimeout> | undefined;
	let stopped = false;
	// Polling is for growth: a transcript stops changing when its run stops, and the server
	// says so with each payload. Keep the last raw payload to skip rebuilding entries when
	// nothing arrived, so read state (window, expanded cards) survives idle polls.
	const [live, setLive] = createSignal(true);
	let lastPayload = "";
	onCleanup(() => {
		stopped = true;
		controller.abort();
		clearTimeout(timer);
	});
	// Refresh saved messages and the current RPC assistant snapshot in the same read-only view.
	async function load(reportOnlyOnce = false) {
		try {
			if (props.record === "report") {
				const { runs } = await api.automations(controller.signal);
				if (stopped) return;
				const run = runs.find((item) => item.id === props.runId);
				if (run?.report === undefined) throw new Error("Final report not found.");
				setReport(run.report);
			} else {
				const { messages, running, streamMessage } = await api.automationTranscript(
					props.runId,
					props.record,
					controller.signal,
				);
				if (stopped) return;
				setLive(running !== false);
				const payload = JSON.stringify(messages);
				if (payload !== lastPayload) {
					lastPayload = payload;
					setSavedEntries(messagesToEntries(messages as MessageLike[]));
				}
				const partial = streamMessage && messagesToEntries([streamMessage])[0];
				setPartialEntry(partial?.kind === "assistant" ? { ...partial, streaming: true } : undefined);
			}
			if (!stopped) setError("");
		} catch (err) {
			if (stopped) return;
			if (entries().length === 0 || reportOnlyOnce) setError(err instanceof Error ? err.message : String(err));
		} finally {
			if (!stopped) setLoading(false);
		}
	}
	onMount(() => {
		void load(true).finally(() => {
			if (transcript && live() && !stopped) {
				const tick = () => {
					void load().finally(() => {
						if (live() && !stopped) timer = setTimeout(tick, 1500);
					});
				};
				timer = setTimeout(tick, 1500);
			}
		});
	});
	const label =
		props.record === "report"
			? "Final report"
			: props.record === "setup"
				? "Setup conversation"
				: props.record === "work"
					? "Orchestrator transcript"
					: `Guard ${Number(props.record.slice(6)) + 1} review`;
	return (
		<div class="screen-fill">
			<Topbar store={props.store} active="automate" />
			<ErrorBanner message={error()} dismiss={() => setError("")} />
			<main class="chat">
				<div class="chat-inner">
					<a href="#/automate">← Automate</a>
					<h1>{label}</h1>
					<p class="muted small">Run {props.runId} · read-only</p>
					<Show when={!loading()} fallback={<p class="muted">Loading record…</p>}>
						<Show when={props.record !== "report"} fallback={<MarkdownBody text={report()} />}>
							<Show when={entries().length} fallback={!error() && <p class="muted">No saved messages.</p>}>
								{/* Stable resetKey keeps the read window (and "show earlier") across live refreshes,
								    matching the Session and subagent viewers. */}
								<Transcript
									entries={entries()}
									resetKey={`${props.runId}:${props.record}`}
									imageScope={{ automation: { id: props.runId, ref: props.record } }}
								/>
							</Show>
						</Show>
					</Show>
				</div>
			</main>
		</div>
	);
}
