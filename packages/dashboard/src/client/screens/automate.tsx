import { batch, createMemo, createSignal, For, Index, type JSX, onCleanup, onMount, Show, untrack } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type { AutomationRun } from "../../shared/automation.js";
import type { FleetDto, RuntimeInfoDto } from "../../shared/protocol.js";
import { api } from "../api.js";
import { BannerRegion, StatusChip } from "../components/common.js";
import { MarkdownBody } from "../components/transcript.js";
import { type AppStore, routeToHash } from "../state/store.js";
import { type FleetInventory, FleetScreen } from "./fleet.js";

const POLL_MS = 3000;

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

function runRecord(run: AutomationRun, ref: string) {
	return { screen: "automation", runId: run.id, ref } as const;
}

function latestSession(run: AutomationRun): string {
	return (
		run.lastSession ??
		(run.guardFiles.length && run.decisions.at(-1)?.action !== "continue"
			? `guard-${run.guardFiles.length - 1}`
			: run.workFile
				? "work"
				: "setup")
	);
}

function elapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
	return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

function RunDetails(props: {
	run: AutomationRun;
	now: number;
	setup?: RuntimeInfoDto;
	children?: JSX.Element;
}): JSX.Element {
	const href = (ref: string) =>
		routeToHash(
			ref === "setup" && props.setup
				? { screen: "session", key: props.setup.key, automationSetup: true }
				: runRecord(props.run, ref),
		);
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

export function AutomateScreen(props: { store: AppStore }): JSX.Element {
	const [fleet, setFleet] = createStore<FleetDto>({ runtimes: [], diskSessions: [] });
	const [runs, setRuns] = createSignal<AutomationRun[]>([]);
	const [runSessions, setRunSessions] = createSignal<Record<string, RuntimeInfoDto>>({});
	const runsById = createMemo(() => new Map(runs().map((run) => [run.id, run])));
	const latestBySetup = createMemo(() => {
		const bySetup = new Map<string, AutomationRun>();
		for (const run of runs()) {
			const current = bySetup.get(run.setupFile);
			if (!current || run.startedAt >= current.startedAt) bySetup.set(run.setupFile, run);
		}
		return bySetup;
	});
	const byRuntime = createMemo(
		() => new Map(Object.entries(runSessions()).map(([id, runtime]) => [runtime.key, runsById().get(id)])),
	);
	const [setupRuntimes, setSetupRuntimes] = createSignal<RuntimeInfoDto[]>([]);
	const setups = createMemo(() => new Map(setupRuntimes().map((runtime) => [runtime.state.sessionFile, runtime])));
	const [now, setNow] = createSignal(Date.now());
	const [inventoryError, setInventoryError] = createSignal<string>();
	const [historyIssue, setHistoryIssue] = createSignal<string>();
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
			const diskSessions = result.diskSetups ?? [];
			const liveSetups = result.setups ?? [];
			const activeBySetup = new Map<string, RuntimeInfoDto>();
			const activeRunStarts = new Map<string, number>();
			for (const run of result.runs) {
				const runtime = result.runSessions?.[run.id];
				if (runtime && run.startedAt >= (activeRunStarts.get(run.setupFile) ?? -Infinity)) {
					activeRunStarts.set(run.setupFile, run.startedAt);
					activeBySetup.set(run.setupFile, runtime);
				}
			}
			for (const runtime of liveSetups) {
				if (runtime.state.sessionFile && !activeBySetup.has(runtime.state.sessionFile))
					activeBySetup.set(runtime.state.sessionFile, runtime);
			}
			const runtimes = [...activeBySetup.values(), ...liveSetups.filter((runtime) => !runtime.state.sessionFile)];
			batch(() => {
				setFleet("runtimes", reconcile(runtimes, { key: "key" }));
				setFleet("diskSessions", reconcile(diskSessions, { key: "path" }));
				setRuns(result.runs);
				setSetupRuntimes(liveSetups);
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

	function openRun(run: AutomationRun): void {
		const runtime = runSessions()[run.id];
		if (runtime?.needsAttention && running(run)) openRuntime(runtime);
		else props.store.navigate(runRecord(run, latestSession(run)));
	}

	function openSaved(session: { path: string }): void {
		const run = latestBySetup().get(session.path);
		if (run) openRun(run);
	}

	function details(path: string | undefined): JSX.Element {
		return (
			<For
				each={runs()
					.filter((run) => run.setupFile === path)
					.map((run) => run.id)
					.reverse()}
			>
				{(id) => {
					const run = () => runsById().get(id)!;
					// Set the default once; the native disclosure owns subsequent toggles.
					const initiallyOpen = untrack(() => running(run()));
					return (
						<details open={initiallyOpen}>
							<summary class="btn btn-small">Run details · {run().status}</summary>
							<RunDetails run={run()} now={now()} setup={setups().get(path)} />
						</details>
					);
				}}
			</For>
		);
	}

	const inventory: FleetInventory = {
		state: () => fleet,
		refresh,
		error: () => inventoryError() ?? historyIssue(),
		get banner() {
			return (
				<>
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
		path: (runtime) => byRuntime().get(runtime.key)?.setupFile ?? runtime.state.sessionFile,
		open(runtime) {
			const run = byRuntime().get(runtime.key);
			if (run) openRun(run);
			else openRuntime(runtime);
		},
		async stop(runtime) {
			const run = byRuntime().get(runtime.key);
			if (!run) await api.stopRuntime(runtime.key);
			else {
				const { warning } = await api.stopAutomation(run.id);
				if (warning) setActionWarning(warning);
			}
		},
		liveDetails: (runtime) => details(inventory.path(runtime)),
		savedDetails: (session) => details(session.path),
		canOpenSaved: (session) => latestBySetup().has(session.path),
		openSaved,
	};
	return <FleetScreen store={props.store} inventory={inventory} />;
}
