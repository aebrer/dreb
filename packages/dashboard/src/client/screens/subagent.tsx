/**
 * Subagent drill-in — live transcript with direct steering while the child is
 * running, hydrated from its on-disk session log so reloads preserve history.
 */

import { createEffect, createMemo, createSignal, For, type JSX, onCleanup, onMount, Show } from "solid-js";
import type { PendingMessagesDto, SubagentArbitrationDto } from "../../shared/protocol.js";
import { api } from "../api.js";
import { type BannerItem, BannerRegion, StatusChip } from "../components/common.js";
import {
	createFleetSidebarUi,
	FleetSidebar,
	FleetSidebarToggle,
	fleetSidebarOrder,
} from "../components/fleet-sidebar.js";
import { ResumeSessionModal, runtimeProjectChoices } from "../components/resume-session-modal.js";
import { Transcript } from "../components/transcript.js";
import { isAbortError } from "../errors.js";
import { bindStickToBottom, createStickToBottom } from "../scrolling.js";
import { type AppStore, findSessionRuntime } from "../state/store.js";
import { autoGrowTextarea, automationRoleLabel, type TranscriptArchive } from "./session.js";

function arbitrationLabel(record: SubagentArbitrationDto): string {
	const step = record.step !== undefined ? `step ${record.step}: ` : "";
	if (record.status === "failure")
		return `${step}failed — ${record.errorMessage ?? record.errorCode ?? "unknown error"}`;
	if (!record.final || record.changed.length === 0) {
		return `${step}kept ${record.proposed.agent} · ${record.proposed.model} · ${record.proposed.thinking}`;
	}
	return `${step}${record.changed.join(", ")} changed → ${record.final.agent} · ${record.final.model} · ${record.final.thinking}`;
}

export function SubagentScreen(props: {
	store: AppStore;
	sessionKey: string;
	agentId: string;
	archive?: TranscriptArchive;
}): JSX.Element {
	const archive = props.archive;
	const parent = () => (archive ? undefined : props.store.sessions[props.sessionKey]);
	const agent = createMemo(() => parent()?.backgroundAgents[props.agentId]);
	const sub = () => parent()?.subagents[props.agentId];
	const entries = () => archive?.entries ?? sub()?.entries;
	const streaming = () => !archive && sub()?.streaming;
	const runtime = createMemo(() =>
		archive ? undefined : findSessionRuntime(props.sessionKey, props.store.sessions, props.store.fleet()),
	);
	const [hydrateError, setHydrateError] = createSignal<string>();
	const [composerText, setComposerText] = createSignal("");
	const [sending, setSending] = createSignal(false);
	const [steerError, setSteerError] = createSignal<string>();
	const [stopping, setStopping] = createSignal(false);
	const [stopError, setStopError] = createSignal<string>();
	const [steeringMode, setSteeringMode] = createSignal<"all" | "one-at-a-time">();
	const [pending, setPending] = createSignal<PendingMessagesDto>({ steering: [], followUp: [] });
	const [showClosedResumeModal, setShowClosedResumeModal] = createSignal(false);
	let disposed = false;
	onCleanup(() => {
		disposed = true;
	});
	const closed = () => parent()?.closed;
	const historicalCwd = () => {
		const closedState = closed();
		if (!closedState) return undefined;
		return (
			closedState.historicalCwd ??
			props.store.fleet().diskSessions.find((session) => session.path === closedState.sessionFile)?.cwd
		);
	};
	const isRunning = () => !archive && !closed() && agent()?.status === "running";
	// The automation runs Orchestrator and Guard sessions; their subagents are read-only too.
	const automationRole = () => runtime()?.automationRole ?? closed()?.automationRole;
	const canSteer = () => isRunning() && !automationRole();
	const parentName = () => runtime()?.state.sessionName ?? automationRoleLabel(automationRole()) ?? props.sessionKey;

	// Fleet sidebar: the other live sessions (the parent session excluded),
	// shared with the session view. Desktop collapse is the persisted
	// preference; mobile is a transient overlay drawer.
	const sidebar = createFleetSidebarUi();
	const sidebarEntries = createMemo(() =>
		archive
			? []
			: fleetSidebarOrder(props.store.fleet().runtimes.filter((runtime) => runtime.key !== props.sessionKey)),
	);
	const hasSidebar = () => sidebarEntries().length > 0;
	const isMobile = sidebar.mobile;
	createEffect(() => {
		if (!hasSidebar()) sidebar.close();
	});
	const sidebarHidden = () => (isMobile() ? !sidebar.open() : sidebar.collapsed());

	let chatRef: HTMLDivElement | undefined;
	let composerRef: HTMLTextAreaElement | undefined;
	let chatInnerRef: HTMLDivElement | undefined;
	const stickToBottom = createStickToBottom({ scroller: () => chatRef });

	onMount(() => {
		if (archive) return;
		const hydration = new AbortController();
		// Hydrate from the on-disk session log: after a reload the live relay
		// state is gone, and even mid-run the log carries everything so far.
		if (!closed()) {
			props.store.hydrateSubagent(props.sessionKey, props.agentId, hydration.signal).catch((err) => {
				if ((hydration.signal.aborted && isAbortError(err)) || closed()) return;
				setHydrateError(err instanceof Error ? err.message : String(err));
			});
		}
		onCleanup(() => hydration.abort());
	});

	// Follow transcript updates whether they come from archive polls or live envelopes.
	createEffect(() => {
		if (archive) archive.entries;
		else props.store.revisions[props.sessionKey];
		stickToBottom.notifyContentChanged();
	});
	// Re-pin when content grows asynchronously (e.g. late syntax highlighting) and
	// when the scroll viewport resizes (surrounding chrome changing clientHeight
	// with no content change and no scroll event).
	onMount(() => {
		stickToBottom.observeContent(chatInnerRef);
		stickToBottom.observeViewport(chatRef);
		if (chatRef) onCleanup(bindStickToBottom(stickToBottom, chatRef, { keyboard: "window" }));
	});
	onCleanup(() => stickToBottom.dispose());

	async function refreshPending(): Promise<void> {
		if (disposed || !canSteer()) return;
		try {
			const result = await api.subagentPending(props.sessionKey, props.agentId);
			if (disposed || !canSteer()) return;
			setSteeringMode(result.steeringMode);
			setPending(result.pending);
			setSteerError(undefined);
		} catch (err) {
			if (!closed()) setSteerError(err instanceof Error ? err.message : String(err));
		}
	}

	onMount(() => {
		if (archive) return;
		void refreshPending();
		const timer = window.setInterval(() => {
			if (canSteer()) void refreshPending();
		}, 1000);
		onCleanup(() => window.clearInterval(timer));
	});

	createEffect(() => {
		composerText();
		if (composerRef) queueMicrotask(() => composerRef && autoGrowTextarea(composerRef));
	});

	async function sendSteer(): Promise<void> {
		const message = composerText();
		if (!message.trim() || sending() || stopping() || !canSteer()) return;
		setSending(true);
		setSteerError(undefined);
		try {
			await api.steerSubagent(props.sessionKey, props.agentId, message);
			setComposerText("");
			await refreshPending();
		} catch (err) {
			if (!closed()) setSteerError(err instanceof Error ? err.message : String(err));
		} finally {
			setSending(false);
		}
	}

	// Stop only this subagent. On success "stopping…" stays until the child's
	// background_agent_end (cancelled) arrives and the view turns read-only; on
	// failure the reason is shown and the button re-enables for a retry.
	async function stop(): Promise<void> {
		if (stopping() || !canSteer()) return;
		setStopping(true);
		setStopError(undefined);
		try {
			await api.abortSubagent(props.sessionKey, props.agentId);
		} catch (err) {
			if (!disposed && !closed()) setStopError(err instanceof Error ? err.message : String(err));
			setStopping(false);
		}
	}

	const banners = createMemo<BannerItem[]>(() => {
		if (archive) return archive.error ? [archive.error] : [];
		const items: BannerItem[] = [];
		const closedState = closed();
		if (closedState && !closedState.bannerDismissed) {
			const actions: NonNullable<BannerItem["actions"]> = [];
			// The automation owns its Orchestrator and Guard sessions; only it can reopen them.
			if (closedState.cwd && closedState.sessionFile && !closedState.automationRole) {
				actions.push({
					label: closedState.resuming ? "resuming…" : "Resume session",
					run: () => props.store.resumeClosedSession(props.sessionKey),
					disabled: closedState.resuming,
				});
			}
			if (closedState.sessionFile && !closedState.automationRole) {
				actions.push({
					label: "Choose directory…",
					run: () => setShowClosedResumeModal(true),
					disabled: closedState.resuming,
				});
			}
			actions.push(
				closedState.automationRole
					? {
							label: "Return to Automate",
							run: () => props.store.navigate({ screen: "automate" }),
							disabled: closedState.resuming,
						}
					: {
							label: "Return to fleet",
							run: () => props.store.navigate({ screen: "fleet" }),
							disabled: closedState.resuming,
						},
			);
			items.push({
				key: "closed",
				text: `session ${props.sessionKey} was closed${
					closedState.resumeError ? `\nResume failed: ${closedState.resumeError}` : ""
				}`,
				tone: closedState.resumeError ? "error" : "warning",
				onDismiss: () => props.store.dismissClosedBanner(props.sessionKey),
				actions,
			});
		}
		for (const status of parent()?.statusEntries ?? []) {
			if (status.dismissed) continue;
			items.push({
				key: `status:${status.id}`,
				text: status.text,
				tone: status.tone,
				onDismiss: () => props.store.dismissStatusBanner(props.sessionKey, status.id),
			});
		}
		for (const toast of parent()?.toasts ?? []) {
			items.push({
				key: `toast:${toast.id}`,
				text: toast.text,
				tone: toast.tone,
				onDismiss: () => props.store.dismissToast(toast.id),
			});
		}
		return items;
	});

	return (
		<div class="session-screen">
			<header class="session-bar">
				<div class="session-bar-inner session-bar-main">
					<div class="session-navigation">
						<a class="back" href={archive ? "#/automate" : `#/session/${props.sessionKey}`}>
							{archive ? "← Automate" : `← ${parentName()}`}
						</a>
					</div>
					<div class="session-heading">
						<span class="agent-type">
							{archive ? "automation" : `subagent · ${agent()?.agentType ?? "unknown"}`}
						</span>
						<span class="title">{archive?.title ?? agent()?.taskSummary ?? props.agentId}</span>
					</div>
					<span class="session-header-actions">
						<Show
							when={isRunning()}
							fallback={
								<StatusChip
									status={!closed() && agent()?.status === "failed" ? "error" : "idle"}
									label={archive ? "read-only" : closed() ? "closed" : agent()?.status}
								/>
							}
						>
							<StatusChip status="running" />
						</Show>
					</span>
				</div>
				<Show when={hasSidebar()}>
					<div class="session-bar-inner session-summary-row">
						<FleetSidebarToggle
							store={props.store}
							runtimes={sidebarEntries()}
							id={sidebar.id}
							hidden={sidebarHidden()}
							onToggle={sidebar.toggle}
						/>
					</div>
				</Show>
			</header>

			<div class="session-body">
				<Show when={hasSidebar()}>
					<FleetSidebar
						id={sidebar.id}
						store={props.store}
						sessionKey={props.sessionKey}
						mobile={isMobile()}
						open={sidebar.open()}
						collapsed={sidebar.collapsed()}
						onNavigate={(key) => {
							props.store.navigate({ screen: "session", key });
							sidebar.close();
						}}
						onClose={() => sidebar.close()}
					/>
				</Show>
				<div class="session-main">
					<BannerRegion banners={banners()} />
					<main class="chat" ref={chatRef}>
						<div class="chat-inner" ref={chatInnerRef}>
							<Show when={(agent()?.arbitrations?.length ?? 0) > 0}>
								<div class="status-line arbitration-history">
									<For each={agent()?.arbitrations ?? []}>
										{(record) => (
											<span class={record.status === "failure" ? "error-reason" : "muted"}>
												arbiter: {arbitrationLabel(record)}
											</span>
										)}
									</For>
								</div>
							</Show>
							<Show when={hydrateError()}>
								<p class="pair-error">{hydrateError()}</p>
							</Show>
							<Show
								when={!archive?.loading && (entries()?.length ?? 0) > 0}
								fallback={
									(!archive?.error || archive.loading) && (
										<p class="muted">
											{archive
												? archive.loading
													? "loading transcript…"
													: "No saved messages."
												: agent()
													? "waiting for output from this agent…"
													: "no data for this agent — it may not have started writing its session log yet."}
										</p>
									)
								}
							>
								<Transcript
									entries={entries()!}
									who={archive ? undefined : (agent()?.agentType ?? "agent")}
									userLabel={archive ? undefined : "task from parent"}
									resetKey={`${props.sessionKey}:${props.agentId}`}
									imageScope={archive?.imageScope ?? { runtimeKey: props.sessionKey, agentId: props.agentId }}
								/>
							</Show>
						</div>
					</main>

					<footer class="dock">
						<div class="dock-inner">
							<Show when={streaming() || canSteer()}>
								<div class="status-line">
									<Show when={streaming()}>
										<span class="working">● working</span>
									</Show>
									<Show when={canSteer()}>
										<button
											type="button"
											class="btn btn-small btn-danger"
											title="Stop only this subagent — the parent session and other subagents keep running"
											disabled={stopping()}
											onClick={() => void stop()}
										>
											{stopping() ? "stopping…" : "■ stop"}
										</button>
									</Show>
								</div>
							</Show>
							<Show
								when={canSteer()}
								fallback={
									<div class="readonly-note">
										{archive
											? "This transcript is read-only."
											: automationRole()
												? "This subagent belongs to an automation run. Its transcript is read-only."
												: closed()
													? "This session is closed; the subagent transcript is read-only."
													: agent()?.status === "cancelled"
														? "This subagent was stopped; its transcript is read-only."
														: "This subagent is no longer running; its transcript is read-only."}
									</div>
								}
							>
								<Show when={stopError()}>
									<p class="pair-error">{stopError()}</p>
								</Show>
								<Show when={steerError()}>
									<p class="pair-error">{steerError()}</p>
								</Show>
								<Show when={pending().steering.length > 0}>
									<output class="pending-chips" aria-label="pending subagent steering messages">
										<For each={pending().steering}>
											{(message) => <span class="pending-chip">steer: {message}</span>}
										</For>
									</output>
								</Show>
								<div class="composer">
									<textarea
										ref={composerRef}
										placeholder="Steer this subagent…"
										value={composerText()}
										disabled={sending() || stopping()}
										onInput={(event) => {
											setComposerText(event.currentTarget.value);
											autoGrowTextarea(event.currentTarget);
										}}
										onKeyDown={(event) => {
											if (event.key === "Enter" && !event.shiftKey && !isMobile()) {
												event.preventDefault();
												void sendSteer();
											}
										}}
									/>
									<div class="composer-row">
										<span class="muted">steering delivery: {steeringMode() ?? "loading…"}</span>
										<button
											type="button"
											class="btn btn-primary btn-small send"
											disabled={sending() || stopping() || composerText().trim().length === 0}
											onClick={() => void sendSteer()}
										>
											{sending() ? "sending…" : "steer ↵"}
										</button>
									</div>
								</div>
							</Show>
						</div>
					</footer>
				</div>
			</div>

			<Show when={showClosedResumeModal() && closed()?.sessionFile}>
				<ResumeSessionModal
					historicalCwd={historicalCwd() ?? closed()?.cwd ?? ""}
					initialCwd={closed()?.cwd}
					recentProjects={runtimeProjectChoices(props.store.fleet())}
					onClose={() => setShowClosedResumeModal(false)}
					onResume={async (cwd) => {
						await props.store.resumeClosedSession(props.sessionKey, cwd);
						const error = props.store.sessions[props.sessionKey]?.closed?.resumeError;
						if (error) throw new Error(error);
						setShowClosedResumeModal(false);
					}}
				/>
			</Show>
		</div>
	);
}
