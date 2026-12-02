/**
 * Fleet overview — home screen. Live-first: one grid of all live session
 * cards (stable path/start order by default, user-selected sorting otherwise), then compact past
 * sessions grouped by project (3 rows + expand) with resume / rename / delete.
 * Screen-local name/path search and live-only attention filtering. "+ new session" modal.
 * On narrow screens (≤700px) search and sort fold behind compact toggles in the
 * section headings so the cards come first; desktop keeps them always visible.
 */

import { createMemo, createSignal, For, type JSX, mergeProps, onMount, Show } from "solid-js";
import type { FleetDto, RuntimeInfoDto, SessionInfoDto } from "../../shared/protocol.js";
import { api } from "../api.js";
import { FleetCard, Modal, relativeTime, Topbar } from "../components/common.js";
import { FleetSortHeader, FleetSortReset, FleetSortToggle, fleetColumnSort } from "../components/fleet-sort-headers.js";
import { RenameSessionModal } from "../components/rename-session-modal.js";
import { ResumeSessionModal, runtimeProjectChoices } from "../components/resume-session-modal.js";
import { SessionCardSummary, sessionCardStatus } from "../components/session-card-summary.js";
import {
	filterFleetDiskSessions,
	filterFleetRuntimes,
	fleetDisplayPath,
	normalizeFleetQuery,
} from "../state/fleet-filtering.js";
import {
	countUnknownOriginalCreation,
	diskSessionDisplayName,
	type FleetSortKey,
	runtimeDisplayName,
	sortFleetDiskGroups,
	sortFleetRuntimes,
} from "../state/fleet-sorting.js";
import { createFleetStatsRefresh } from "../state/fleet-stats-refresh.js";
import { createNarrowViewport } from "../state/narrow-viewport.js";
import { fleetSort } from "../state/preferences.js";
import type { AppStore } from "../state/store.js";

export { fleetGroupKey } from "../state/fleet-sorting.js";

export interface FleetInventory {
	state(): FleetDto;
	/** Called after a successful mutation; the caller owns initial loading and polling. */
	refresh(): Promise<void>;
	error(): string | undefined;
	banner?: JSX.Element;
	path(runtime: RuntimeInfoDto): string | undefined;
	canOpenSaved(session: SessionInfoDto): boolean;
	openSaved(session: SessionInfoDto): void;
	open(runtime: RuntimeInfoDto): void;
	stop(runtime: RuntimeInfoDto): Promise<void>;
	liveDetails?(runtime: RuntimeInfoDto): JSX.Element;
	savedDetails?(session: SessionInfoDto): JSX.Element;
	/** What else the delete confirmation removes along with this saved session. */
	deleteNote?(session: SessionInfoDto): string | undefined;
}

const SORT_HELP: Record<FleetSortKey, string> = {
	default:
		"Live cards keep a stable project/start order; past sessions are newest first. Session sidebars always stay stable.",
	activity: "Live cards can move as activity updates. Past project groups follow their first sorted session.",
	created:
		"Original session creation, not runtime start. Unknown dates sort last until saved-session metadata is available.",
	started: "Live sessions only. Past sessions keep their default newest-first order in either direction.",
	name: "Sorts the displayed session names. Past project groups follow their first sorted session; sidebars stay stable.",
	path: "Live cards use their runtime path; past sessions keep their historical project groups. Sidebars stay stable.",
};

function SessionTime(props: { value: string; label: string }): JSX.Element {
	const timestamp = () => Date.parse(props.value);
	// The suffix is its own node so the narrowest phones can hide it visually (app.css).
	const relative = () => relativeTime(props.value).split(/(?= ago$)/);
	return (
		<Show when={Number.isFinite(timestamp())} fallback={<span title={`Unknown ${props.label}`}>—</span>}>
			<time dateTime={props.value} title={new Date(timestamp()).toLocaleString()}>
				{relative()[0]}
				<Show when={relative()[1]}>{(suffix) => <span class="session-time-suffix">{suffix()}</span>}</Show>
			</time>
		</Show>
	);
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function SessionCard(props: {
	store: AppStore;
	runtime: RuntimeInfoDto;
	saved?: SessionInfoDto;
	inventory?: FleetInventory;
	refreshAfterMutation: () => Promise<void>;
}): JSX.Element {
	const status = () => sessionCardStatus(props.store, props.runtime);
	const [stopping, setStopping] = createSignal(false);
	const [error, setError] = createSignal<string>();

	function open(): void {
		if (!props.inventory) {
			props.store.navigate({ screen: "session", key: props.runtime.key });
			return;
		}
		setError(undefined);
		try {
			props.inventory.open(props.runtime);
		} catch (err) {
			setError(`Failed to open session: ${errorMessage(err)}`);
		}
	}

	async function stop(): Promise<void> {
		if (!props.inventory) {
			await api.stopRuntime(props.runtime.key);
			await props.store.removeRuntime(props.runtime.key);
			return;
		}
		if (stopping()) return;
		setStopping(true);
		setError(undefined);
		try {
			await props.inventory.stop(props.runtime);
			await props.refreshAfterMutation();
		} catch (err) {
			setError(`Failed to stop runtime: ${errorMessage(err)}`);
		} finally {
			setStopping(false);
		}
	}

	return (
		<FleetCard status={status()}>
			<SessionCardSummary store={props.store} runtime={props.runtime} saved={props.saved} />
			{props.inventory?.liveDetails?.(props.runtime)}
			<div class="session-actions">
				<button type="button" class="btn btn-small btn-primary" onClick={open}>
					open
				</button>
				<button type="button" class="btn btn-small btn-danger" disabled={stopping()} onClick={stop}>
					stop runtime
				</button>
			</div>
			<Show when={error()}>
				<p class="pair-error" role="alert">
					{error()}
				</p>
			</Show>
		</FleetCard>
	);
}

function NewSessionModal(props: {
	automation: boolean;
	initialCwd?: string;
	recentProjects: string[];
	onCreate: (cwd: string, firstPrompt?: string) => Promise<void>;
	onClose: () => void;
}): JSX.Element {
	const [cwd, setCwd] = createSignal(props.initialCwd ?? "");
	const [firstPrompt, setFirstPrompt] = createSignal("");
	const [error, setError] = createSignal<string>();
	const [busy, setBusy] = createSignal(false);

	async function create() {
		if (busy() || !cwd()) return;
		setBusy(true);
		setError(undefined);
		try {
			await props.onCreate(cwd(), firstPrompt() || undefined);
			props.onClose();
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	}

	const canDismiss = () => !props.automation || !busy();
	const close = () => {
		if (canDismiss()) props.onClose();
	};
	return (
		<Modal
			title={props.automation ? "new automation" : "new session"}
			onDismiss={close}
			actions={
				<>
					<button type="button" class="btn btn-small" disabled={!canDismiss()} onClick={close}>
						cancel
					</button>
					<button type="button" class="btn btn-small btn-primary" disabled={busy() || !cwd()} onClick={create}>
						{busy() ? "starting…" : props.automation ? "start automation" : "start session"}
					</button>
				</>
			}
		>
			<div class="field">
				<label for="new-session-cwd">project path</label>
				<input
					id="new-session-cwd"
					type="text"
					value={cwd()}
					placeholder="/path/to/project"
					onInput={(e) => setCwd(e.currentTarget.value)}
				/>
			</div>
			<Show when={props.recentProjects.length > 0}>
				<div class="field">
					<label for="recent-projects-list">recent projects</label>
					<div class="recent-projects" id="recent-projects-list">
						<For each={props.recentProjects}>
							{(project) => (
								<button type="button" onClick={() => setCwd(project)}>
									{fleetDisplayPath(project)}
								</button>
							)}
						</For>
					</div>
				</div>
			</Show>
			<div class="field">
				<label for="new-session-prompt">first prompt (optional)</label>
				<textarea
					id="new-session-prompt"
					rows="3"
					value={firstPrompt()}
					onInput={(e) => setFirstPrompt(e.currentTarget.value)}
				/>
			</div>
			<Show when={error()}>
				<p class="pair-error" role={props.automation ? "alert" : undefined}>
					{error()}
				</p>
			</Show>
		</Modal>
	);
}

export function FleetScreen(props: { store: AppStore; inventory?: FleetInventory }): JSX.Element {
	const fleet = () => props.inventory?.state() ?? props.store.fleet();
	// The shared summary uses Fleet to look up a live runtime's historical directory.
	const inventoryStore = mergeProps(props.store, { fleet });
	const screen = () => (props.inventory ? "automate" : "fleet");
	const fileOf = (runtime: RuntimeInfoDto) => props.inventory?.path(runtime) ?? runtime.state.sessionFile;
	const savedByFile = createMemo(() => new Map(fleet().diskSessions.map((session) => [session.path, session])));
	const backingSession = (runtime: RuntimeInfoDto) => {
		const path = fileOf(runtime);
		return path && path !== runtime.state.sessionFile ? savedByFile().get(path) : undefined;
	};
	const [refreshError, setRefreshError] = createSignal<string>();
	const loadError = () => (props.inventory ? (props.inventory.error() ?? refreshError()) : props.store.fleetError());
	const fleetStatsError = () => (props.inventory ? undefined : props.store.fleetStatsError());
	const [newSessionCwd, setNewSessionCwd] = createSignal<string | undefined>();
	const [showNewSession, setShowNewSession] = createSignal(false);
	const [confirmDelete, setConfirmDelete] = createSignal<SessionInfoDto>();
	const [deleteBusy, setDeleteBusy] = createSignal(false);
	const [deleteError, setDeleteError] = createSignal<string>();
	const [renameTarget, setRenameTarget] = createSignal<SessionInfoDto>();
	const [resumeSession, setResumeSession] = createSignal<SessionInfoDto>();
	const [expandedGroups, setExpandedGroups] = createSignal<Record<string, boolean>>({});
	const [query, setQuery] = createSignal("");
	const [attentionOnly, setAttentionOnly] = createSignal(false);
	const searchActive = createMemo(() => !!normalizeFleetQuery(query()));
	const filtersActive = createMemo(() => searchActive() || attentionOnly());
	// Narrow screens only: screen-local disclosure state, like the filters themselves.
	const narrow = createNarrowViewport();
	const [searchToggled, setSearchToggled] = createSignal(false);
	const [liveSortOpen, setLiveSortOpen] = createSignal(false);
	const [pastSortOpen, setPastSortOpen] = createSignal(false);
	// An active filter keeps search open, so it can never be hidden behind its toggle.
	const searchOpen = () => searchToggled() || filtersActive();
	let compactSearchInput: HTMLInputElement | undefined;
	const [resumeError, setResumeError] = createSignal<string>();
	const resumeRequests = new Map<string, Promise<void>>();
	let fleetMain: HTMLElement | undefined;

	// Moving an existing card/group with insertBefore can blur its focused control.
	// Restore only a still-mounted control, after reconciliation, and never steal
	// focus from a newly focused control/dialog or a different route.
	function retainFocusAcrossReorder(): void {
		const focused = document.activeElement;
		if (!(focused instanceof HTMLElement) || !fleetMain?.contains(focused)) return;
		queueMicrotask(() => {
			if (focused.isConnected && fleetMain?.isConnected && document.activeElement === document.body) {
				focused.focus({ preventScroll: true });
			}
		});
	}

	const liveRuntimes = createMemo(() => {
		retainFocusAcrossReorder();
		const state = fleet();
		const localName = (runtime: RuntimeInfoDto) => {
			const backing = backingSession(runtime);
			return backing ? diskSessionDisplayName(backing) : props.store.sessions[runtime.key]?.sessionName;
		};
		return sortFleetRuntimes(
			filterFleetRuntimes(state.runtimes, query(), attentionOnly(), localName),
			state.diskSessions,
			fleetSort(),
			(runtime) => runtimeDisplayName(runtime, localName(runtime)),
			props.inventory ? fileOf : undefined,
		);
	});
	const liveKey = (runtime: RuntimeInfoDto) => props.inventory?.path(runtime) ?? runtime.key;
	const liveByKey = createMemo(() => new Map(liveRuntimes().map((runtime) => [liveKey(runtime), runtime])));
	const diskGroups = createMemo(() => {
		retainFocusAcrossReorder();
		const state = fleet();
		// Filter before grouping so each group follows its first matching member.
		// Always exclude ALL live files, including runtimes hidden by either filter.
		return sortFleetDiskGroups(
			filterFleetDiskSessions(state.diskSessions, query()),
			state.runtimes,
			fleetSort(),
			fileOf,
		);
	});
	const diskByProject = createMemo(() => new Map(diskGroups()));
	// Visible counterpart to the screen-reader help: says why some cards sit last.
	// Counts only the live cards currently shown, so it agrees with active filters.
	const unknownLiveCreation = createMemo(() => {
		if (fleetSort().key !== "created") return 0;
		return countUnknownOriginalCreation(liveRuntimes(), fleet().diskSessions, fileOf);
	});
	const matchingPastCount = createMemo(() => diskGroups().reduce((total, [, sessions]) => total + sessions.length, 0));
	const hasPastSessions = createMemo(() => {
		const state = fleet();
		const liveFiles = new Set(state.runtimes.map(fileOf).filter(Boolean));
		return state.diskSessions.some((session) => !liveFiles.has(session.path));
	});

	const counts = createMemo(() => {
		const state = fleet();
		return {
			live: state.runtimes.length,
			attention: state.runtimes.filter((r) => r.needsAttention).length,
			disk: state.diskSessions.length,
		};
	});
	const inventoryShown = () => counts().live > 0 || counts().disk > 0 || !!loadError();
	const liveSectionShown = () => counts().live > 0 || attentionOnly();
	/** The section heading that holds the narrow-screen search toggle: the first one rendered. */
	const searchHost = (): "live" | "past" | undefined => {
		if (!inventoryShown()) return undefined;
		if (liveSectionShown()) return "live";
		return hasPastSessions() ? "past" : undefined;
	};

	function toggleSearch(): void {
		// Collapsing would hide an active filter; take the user to the input instead.
		if (searchOpen() && !filtersActive()) {
			setSearchToggled(false);
			return;
		}
		setSearchToggled(true);
		compactSearchInput?.focus();
	}

	const recentProjects = createMemo(() => {
		const normal = props.store.fleet();
		if (!props.inventory) return runtimeProjectChoices(normal);
		const current = props.inventory.state();
		return runtimeProjectChoices({
			runtimes: [...current.runtimes, ...normal.runtimes],
			diskSessions: [...current.diskSessions, ...normal.diskSessions],
		});
	});

	if (!props.inventory) createFleetStatsRefresh(props.store, () => !props.inventory);

	// A failed post-mutation refresh must not turn a successful action into a retry.
	async function refreshAfterMutation(): Promise<void> {
		const inventory = props.inventory;
		try {
			if (inventory) {
				await inventory.refresh();
				setRefreshError(undefined);
			} else {
				await props.store.refreshDiskSessions();
			}
		} catch (err) {
			if (inventory) setRefreshError(errorMessage(err));
			// Normal Fleet reports refresh failures through the store's fleet error.
		}
	}

	async function createSession(cwd: string, firstPrompt?: string): Promise<void> {
		const runtime = await api.createRuntime(cwd, { firstPrompt, ...(props.inventory && { automationSetup: true }) });
		if (!props.inventory) props.store.upsertRuntime(runtime);
		await refreshAfterMutation();
	}

	function resumeIn(session: SessionInfoDto, cwd: string): Promise<void> {
		const existing = resumeRequests.get(session.path);
		if (existing) return existing;

		const request = Promise.resolve()
			.then(async () => {
				setResumeError(undefined);
				const runtime = await api.createRuntime(cwd, { sessionPath: session.path });
				if (props.inventory) props.store.rememberAutomationRuntime(runtime);
				else props.store.upsertRuntime(runtime);
				void refreshAfterMutation();
				props.store.navigate({
					screen: "session",
					key: runtime.key,
					...(props.inventory && { automationSetup: true }),
				});
			})
			.finally(() => resumeRequests.delete(session.path));
		resumeRequests.set(session.path, request);
		return request;
	}

	function closeDeleteConfirm(): void {
		if (deleteBusy()) return;
		setConfirmDelete(undefined);
		setDeleteError(undefined);
	}

	async function confirmDeletion(session: SessionInfoDto): Promise<void> {
		if (deleteBusy()) return;
		setDeleteBusy(true);
		setDeleteError(undefined);
		try {
			await api.deleteSession(session.path);
		} catch (err) {
			setDeleteError(`Failed to delete session: ${errorMessage(err)}`);
			return;
		} finally {
			setDeleteBusy(false);
		}
		setConfirmDelete(undefined);
		void refreshAfterMutation();
	}

	async function resume(session: SessionInfoDto): Promise<void> {
		if (session.cwdAvailable === false) {
			setResumeSession(session);
			return;
		}
		try {
			// Re-resolve the historical path at runtime creation time rather than
			// trusting an inventory-time canonical target that a symlink may outlive.
			await resumeIn(session, session.cwd);
		} catch (err) {
			const status = (err as { status?: unknown })?.status;
			if (status === 400 || status === 404) {
				setResumeSession({ ...session, cwdAvailable: false, resolvedCwd: undefined });
				return;
			}
			setResumeError(`Failed to resume session: ${errorMessage(err)}`);
		}
	}

	// Desktop's always-visible filter row, or a narrow screen's section-heading
	// panel. Only one placement is mounted at a time.
	const searchField = (compact: boolean) => (
		<div class="fleet-search-field">
			<label for="fleet-search" classList={{ "fleet-visually-hidden": compact }}>
				Search sessions
			</label>
			<input
				ref={(input) => {
					if (compact) compactSearchInput = input;
				}}
				id="fleet-search"
				class="input"
				type="search"
				placeholder="Session name or project path…"
				value={query()}
				onInput={(event) => {
					setQuery(event.currentTarget.value);
					// A typed search keeps its panel open after clearing, ready for the next query.
					setSearchToggled(true);
				}}
			/>
		</div>
	);
	const clearFilters = (compact: boolean) => (
		<button
			type="button"
			class="btn fleet-clear-filters"
			classList={{ "btn-small": compact }}
			aria-label={compact ? "Clear filters" : undefined}
			disabled={!query() && !attentionOnly()}
			onClick={() => {
				setQuery("");
				setAttentionOnly(false);
			}}
		>
			{compact ? "clear" : "Clear filters"}
		</button>
	);
	const filterResults = () => (
		<output
			class="fleet-filter-results muted small"
			classList={{ "fleet-filter-results-active": filtersActive() }}
			aria-live="polite"
			aria-atomic="true"
		>
			<Show when={attentionOnly()}>Needs attention · live sessions only. </Show>
			{filtersActive()
				? `${liveRuntimes().length} matching live sessions · ${matchingPastCount()} matching past sessions. Past groups preview up to 3 matches unless expanded.`
				: ""}
		</output>
	);
	const searchToggle = () => (
		<button
			type="button"
			class="btn btn-small fleet-panel-toggle"
			classList={{ "fleet-panel-toggle-active": filtersActive() }}
			aria-expanded={searchOpen()}
			aria-controls="fleet-search-panel"
			onClick={toggleSearch}
		>
			search
		</button>
	);
	// Narrow screens: one search panel, built once. When live sessions start or end,
	// search follows the first section heading, so the panel is moved there, never
	// rebuilt: the query, its caret and the results region survive. The move blurs a
	// focused input; retainFocusAcrossReorder, which runs on every inventory and
	// filter change, refocuses it. The results stay outside the collapsible panel so
	// changes are announced.
	const compactSearch = [
		<div id="fleet-search-panel" class="fleet-mobile-panel" hidden={!searchOpen()}>
			<div class="fleet-search-row">
				{searchField(true)}
				{clearFilters(true)}
			</div>
		</div>,
		filterResults(),
	] as Node[];
	/**
	 * Where the compact search sits in a heading. Its nodes are appended here rather
	 * than rendered as children, because Solid removes the nodes a branch rendered
	 * when that branch closes, even after another heading has taken them.
	 */
	const CompactSearchSlot = () => {
		let slot!: HTMLDivElement;
		onMount(() => slot.append(...compactSearch));
		return <div class="fleet-search-slot" ref={slot} />;
	};
	const liveSortOptions = () => (
		<fieldset class="fleet-live-headers" aria-label="Sort live sessions" aria-describedby="fleet-sort-help">
			<FleetSortHeader sortKey="name" />
			<FleetSortHeader sortKey="created" />
			<FleetSortHeader sortKey="started" />
			<FleetSortHeader sortKey="activity" />
			<FleetSortHeader sortKey="path" />
			<FleetSortReset />
		</fieldset>
	);

	return (
		<div class="screen-fill">
			<Topbar store={props.store} active={screen()} />
			{props.inventory?.banner}
			<main class="container" ref={fleetMain}>
				<div class="fleet-head">
					<div class="fleet-head-title">
						<h1>{screen()}</h1>
						<div class="fleet-counts muted small">
							<fieldset class="fleet-live-filters" aria-label="Filter live sessions">
								<button
									type="button"
									class="fleet-count-filter"
									aria-pressed={!attentionOnly()}
									onClick={() => setAttentionOnly(false)}
								>
									{counts().live} live
								</button>
								<span aria-hidden="true">·</span>
								<button
									type="button"
									class="fleet-count-filter"
									aria-pressed={attentionOnly()}
									onClick={() => setAttentionOnly((current) => !current)}
								>
									{counts().attention} needs attention
								</button>
							</fieldset>
							<span aria-hidden="true">·</span>
							<span>{counts().disk} on disk</span>
						</div>
					</div>
					<button
						type="button"
						class="btn btn-primary"
						onClick={() => {
							setNewSessionCwd(undefined);
							setShowNewSession(true);
						}}
					>
						{props.inventory ? "+ new automation" : "+ new session"}
					</button>
				</div>

				{/* Narrow screens move search into the first section heading; with no section, it stays here. */}
				<Show when={!narrow() || !searchHost()}>
					<div class="fleet-filters">
						{searchField(false)}
						{clearFilters(false)}
						{filterResults()}
					</div>
				</Show>

				<output id="fleet-sort-help" class="fleet-visually-hidden">
					{SORT_HELP[fleetSort().key]}
				</output>

				<Show when={loadError()}>
					{(error) => (
						<div class="settings-error" role="alert">
							{props.inventory ? "Automation inventory could not be loaded:" : "Fleet could not be loaded:"}{" "}
							{error()}
						</div>
					)}
				</Show>
				<Show when={fleetStatsError()}>
					<div class="settings-error" role="alert">
						Fleet stats could not be refreshed: {fleetStatsError()}
					</div>
				</Show>

				<Show
					when={inventoryShown()}
					fallback={
						<div class="empty-state">
							<p>No sessions yet.</p>
							<p style={{ "margin-top": "8px" }}>
								<button type="button" class="btn btn-primary" onClick={() => setShowNewSession(true)}>
									{props.inventory ? "+ create your first automation" : "+ create your first session"}
								</button>
							</p>
						</div>
					}
				>
					<Show when={liveSectionShown()}>
						<section class="live-sessions" aria-labelledby="live-sessions-heading">
							<div class="fleet-section-head">
								<h2 id="live-sessions-heading">live sessions</h2>
								<Show when={narrow()} fallback={liveSortOptions()}>
									<div class="fleet-panel-toggles">
										{searchToggle()}
										<FleetSortToggle
											expanded={liveSortOpen()}
											controls="fleet-live-sort-panel"
											onToggle={() => setLiveSortOpen((open) => !open)}
										/>
									</div>
								</Show>
							</div>
							<Show when={narrow()}>
								<CompactSearchSlot />
								<div id="fleet-live-sort-panel" class="fleet-mobile-panel" hidden={!liveSortOpen()}>
									{liveSortOptions()}
								</div>
							</Show>
							<Show when={liveRuntimes().length === 0}>
								<p class="muted">No live sessions match these filters.</p>
							</Show>
							<Show when={unknownLiveCreation() > 0}>
								<p class="fleet-live-note muted small">
									{unknownLiveCreation() === 1
										? "1 live session has no known creation date yet, so it is listed last."
										: `${unknownLiveCreation()} live sessions have no known creation date yet, so they are listed last.`}
								</p>
							</Show>
							<div class="session-grid">
								<For each={liveRuntimes().map(liveKey)}>
									{(key) => (
										<Show when={liveByKey().get(key)}>
											{(runtime) => (
												<SessionCard
													store={props.inventory ? inventoryStore : props.store}
													runtime={runtime()}
													saved={backingSession(runtime())}
													inventory={props.inventory}
													refreshAfterMutation={refreshAfterMutation}
												/>
											)}
										</Show>
									)}
								</For>
							</div>
						</section>
					</Show>

					<Show when={hasPastSessions()}>
						<section class="past-sessions" aria-labelledby="past-sessions-heading">
							<div class="fleet-section-head">
								<h2 id="past-sessions-heading">past sessions</h2>
								<Show
									when={narrow()}
									fallback={
										<fieldset class="fleet-project-order" aria-label="Sort past projects">
											<FleetSortHeader sortKey="path" />
											<FleetSortReset />
										</fieldset>
									}
								>
									<div class="fleet-panel-toggles">
										<Show when={searchHost() === "past"}>{searchToggle()}</Show>
										<FleetSortToggle
											expanded={pastSortOpen()}
											controls="fleet-past-sort-panel"
											onToggle={() => setPastSortOpen((open) => !open)}
										/>
									</div>
								</Show>
							</div>
							<Show when={narrow()}>
								<Show when={searchHost() === "past"}>
									<CompactSearchSlot />
								</Show>
								{/* The table's sorting headings are not shown on narrow screens; these replace them. */}
								<div id="fleet-past-sort-panel" class="fleet-mobile-panel" hidden={!pastSortOpen()}>
									<fieldset
										class="fleet-past-sort-options"
										aria-label="Sort past sessions"
										aria-describedby="fleet-sort-help"
									>
										<FleetSortHeader sortKey="name" />
										<FleetSortHeader sortKey="created" />
										<FleetSortHeader sortKey="activity" />
										<FleetSortHeader sortKey="path" />
										<FleetSortReset />
									</fieldset>
								</div>
							</Show>
							<Show when={fleetSort().key === "started"}>
								<p class="fleet-history-note muted small">
									Runtime started applies to live sessions only. Past sessions stay newest first.
								</p>
							</Show>
							<Show when={resumeError()}>
								<p class="pair-error" role={props.inventory ? "alert" : undefined}>
									{resumeError()}
								</p>
							</Show>
							<Show when={diskGroups().length === 0}>
								<p class="muted">No past sessions match this search.</p>
							</Show>
							<table class="fleet-session-table" aria-describedby="fleet-sort-help">
								<caption class="fleet-visually-hidden">
									Past sessions grouped by project. Click a heading to sort all groups; click again to reverse.
									Messages are informational.
								</caption>
								<thead>
									<tr>
										<th scope="col" id="fleet-session-column" aria-sort={fleetColumnSort("name")}>
											<FleetSortHeader sortKey="name" />
										</th>
										<th
											scope="col"
											id="fleet-created-column"
											class="fleet-date-column"
											aria-sort={fleetColumnSort("created")}
										>
											<FleetSortHeader sortKey="created" />
										</th>
										<th
											scope="col"
											id="fleet-activity-column"
											class="fleet-date-column"
											aria-sort={fleetColumnSort("activity")}
										>
											<FleetSortHeader sortKey="activity" />
										</th>
										<th
											scope="col"
											id="fleet-messages-column"
											class="fleet-messages-column fleet-static-heading"
										>
											Messages
										</th>
										<th
											scope="col"
											id="fleet-actions-column"
											class="fleet-actions-column fleet-static-heading"
										>
											Actions
										</th>
									</tr>
								</thead>
								<For each={diskGroups().map(([project]) => project)}>
									{(project) => {
										const sessions = () => diskByProject().get(project) ?? [];
										const expanded = () => expandedGroups()[project] ?? false;
										const visible = () => (expanded() ? sessions() : sessions().slice(0, 3));
										const byPath = createMemo(
											() => new Map(sessions().map((session) => [session.path, session])),
										);
										const newSessionCwd = () => {
											const candidate = sessions().find(
												(session) => session.resolvedCwd || session.cwdAvailable !== false,
											);
											if (!candidate) return undefined;
											return project === "/tmp" ? project : (candidate.resolvedCwd ?? candidate.cwd);
										};
										const unavailable = () => sessions().every((session) => session.cwdAvailable === false);
										return (
											<tbody class="project-group">
												<tr class="fleet-project-row">
													<th scope="rowgroup" colSpan={5}>
														<div class="group-head">
															<h3>{project ? fleetDisplayPath(project) : "(not recorded)"}</h3>
															<span class="muted small">
																{sessions().length} {searchActive() ? "matching sessions" : "on disk"}
																{unavailable() ? " · original path unavailable" : ""}
															</span>
															<Show when={newSessionCwd()}>
																{(cwd) => (
																	<button
																		type="button"
																		class="btn btn-small"
																		onClick={() => {
																			setNewSessionCwd(cwd());
																			setShowNewSession(true);
																		}}
																	>
																		+ new
																	</button>
																)}
															</Show>
														</div>
													</th>
												</tr>
												<For each={visible().map((session) => session.path)}>
													{(path) => (
														<Show when={byPath().get(path)}>
															{(session) => (
																<tr class="disk-row">
																	<td class="fleet-name-cell" headers="fleet-session-column">
																		<span class="name" classList={{ muted: !session().name }}>
																			{diskSessionDisplayName(session())}
																		</span>
																		{props.inventory?.savedDetails?.(session())}
																		<Show when={session().cwdAvailable === false}>
																			<span class="meta disk-path-status">
																				original path unavailable
																			</span>
																		</Show>
																	</td>
																	<td class="disk-created" headers="fleet-created-column">
																		<SessionTime value={session().created} label="session creation" />
																	</td>
																	<td class="disk-activity" headers="fleet-activity-column">
																		<SessionTime value={session().modified} label="last activity" />
																	</td>
																	<td class="disk-messages" headers="fleet-messages-column">
																		{session().messageCount}
																	</td>
																	<td headers="fleet-actions-column" class="fleet-actions-cell">
																		<span class="actions">
																			<Show when={props.inventory?.canOpenSaved(session())}>
																				<button
																					type="button"
																					class="btn btn-small"
																					onClick={() => props.inventory?.openSaved(session())}
																				>
																					open
																				</button>
																			</Show>
																			<button
																				type="button"
																				class="btn btn-small"
																				onClick={() => resume(session())}
																			>
																				resume
																			</button>
																			<button
																				type="button"
																				class="btn btn-small"
																				onClick={() => setRenameTarget(session())}
																			>
																				rename
																			</button>
																			<button
																				type="button"
																				class="btn btn-small btn-danger"
																				onClick={() => {
																					setDeleteError(undefined);
																					setConfirmDelete(session());
																				}}
																			>
																				delete
																			</button>
																		</span>
																	</td>
																</tr>
															)}
														</Show>
													)}
												</For>
												<Show when={sessions().length > 3}>
													<tr class="fleet-more-row">
														<td colSpan={5}>
															<button
																type="button"
																class="disk-more"
																onClick={() =>
																	setExpandedGroups((current) => ({
																		...current,
																		[project]: !expanded(),
																	}))
																}
															>
																{expanded()
																	? "show fewer ←"
																	: `all ${sessions().length} ${searchActive() ? "matches" : "on disk"} →`}
															</button>
														</td>
													</tr>
												</Show>
											</tbody>
										);
									}}
								</For>
							</table>
						</section>
					</Show>
				</Show>
			</main>

			<Show when={resumeSession()}>
				{(session) => (
					<ResumeSessionModal
						historicalCwd={session().cwd}
						historicalUnavailable
						recentProjects={recentProjects()}
						onClose={() => setResumeSession(undefined)}
						onResume={async (cwd) => {
							await resumeIn(session(), cwd);
							setResumeSession(undefined);
						}}
					/>
				)}
			</Show>

			<Show when={showNewSession()}>
				<NewSessionModal
					automation={!!props.inventory}
					initialCwd={newSessionCwd()}
					recentProjects={recentProjects()}
					onCreate={createSession}
					onClose={() => setShowNewSession(false)}
				/>
			</Show>

			<Show when={renameTarget()} keyed>
				{(session) => (
					<RenameSessionModal
						session={session}
						onClose={() => setRenameTarget(undefined)}
						onGenerate={async (signal) => (await api.generateSessionTitle(session.path, signal)).title}
						onRename={async (name) => {
							await api.renameDiskSession(session.path, name);
							setRenameTarget(undefined);
							void refreshAfterMutation();
						}}
					/>
				)}
			</Show>

			<Show when={confirmDelete()}>
				{(session) => (
					<Modal
						title="delete session?"
						onDismiss={closeDeleteConfirm}
						actions={
							<>
								<button
									type="button"
									class="btn btn-small"
									disabled={deleteBusy()}
									onClick={closeDeleteConfirm}
								>
									cancel
								</button>
								<button
									type="button"
									class="btn btn-small btn-danger"
									disabled={deleteBusy()}
									onClick={() => void confirmDeletion(session())}
								>
									{deleteBusy() ? "deleting…" : "delete"}
								</button>
							</>
						}
					>
						<p>
							{`${session().name ?? session().firstMessage.slice(0, 80)} — ${session().messageCount} messages. The session file is moved to trash where supported.`}
						</p>
						<Show when={props.inventory?.deleteNote?.(session())}>{(note) => <p>{note()}</p>}</Show>
						<Show when={deleteError()}>
							<p class="pair-error" role="alert">
								{deleteError()}
							</p>
						</Show>
					</Modal>
				)}
			</Show>
		</div>
	);
}
