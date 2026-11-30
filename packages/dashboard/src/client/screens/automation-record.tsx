import { batch, createSignal, For, type JSX, Match, onCleanup, onMount, Show, Switch } from "solid-js";
import type { AutomationRun, AutomationWork } from "../../shared/automation.js";
import { api } from "../api.js";
import { type BannerItem, BannerRegion, Topbar } from "../components/common.js";
import { MarkdownBody } from "../components/transcript.js";
import { type MessageLike, messagesToEntries, type TranscriptEntry } from "../state/reducer.js";
import type { AppStore } from "../state/store.js";
import { SessionScreen, type TranscriptArchive } from "./session.js";
import { SubagentScreen } from "./subagent.js";

const RECORD_POLL_MS = 3000;
const TRANSCRIPT_POLL_MS = 1500;

function errorBanner(err: unknown, dismiss: () => void): BannerItem {
	return {
		key: "automation-record",
		text: err instanceof Error ? err.message : String(err),
		tone: "error",
		onDismiss: dismiss,
	};
}

function live(run: AutomationRun): boolean {
	return run.status === "working" || run.status === "reviewing";
}

function timestamp(at: number): JSX.Element {
	return <time dateTime={new Date(at).toISOString()}>{new Date(at).toLocaleString()}</time>;
}

/** The Orchestrator turn that a Guard review read. */
function WorkSummary(props: { work?: AutomationWork }): JSX.Element {
	return (
		<Show when={props.work} fallback={<p class="muted">Not recorded for this run.</p>}>
			{(work) => (
				<>
					<Show when={work().text}>{(text) => <MarkdownBody text={text()} />}</Show>
					<Show when={work().error}>{(error) => <p class="error-reason">Error: {error()}</p>}</Show>
					<Show when={work().text === undefined && work().error === undefined}>
						<p class="muted">The turn ended without a text reply.</p>
					</Show>
					<Show when={work().inputRequests?.length}>
						<p>Unanswered questions (nobody answers during automation):</p>
						<ul>
							<For each={work().inputRequests}>
								{(request) => (
									<Show
										when={request.questions}
										fallback={
											<li>
												{request.method}
												{request.title ? `: ${request.title}` : ""}
												{request.message ? ` — ${request.message}` : ""}
												{request.options?.length ? ` (${request.options.join(", ")})` : ""}
											</li>
										}
									>
										{(questions) => (
											<For each={questions()}>
												{(question) => (
													<li>
														<MarkdownBody
															text={
																question.title
																	? `**${question.title}** ${question.question}`
																	: question.question
															}
														/>
														<Show when={question.options?.length}>
															<span class="muted small">Options: {question.options!.join(", ")}</span>
														</Show>
													</li>
												)}
											</For>
										)}
									</Show>
								)}
							</For>
						</ul>
					</Show>
				</>
			)}
		</Show>
	);
}

function DecisionHistory(props: { run: AutomationRun }): JSX.Element {
	return (
		<Show
			when={props.run.decisions.length > 0 || props.run.underReview}
			fallback={<p class="muted">No Guard reviews yet.</p>}
		>
			<ol class="automation-decisions">
				<For each={props.run.decisions}>
					{(decision, index) => (
						<li>
							<h2>
								Review {index() + 1} · {timestamp(decision.at)}
							</h2>
							<h3>Orchestrator's final message</h3>
							<WorkSummary work={decision.work} />
							<h3>Guard: {decision.action === "stop" ? "Stop" : "Continue"}</h3>
							<MarkdownBody text={decision.report} />
						</li>
					)}
				</For>
				<Show when={props.run.underReview}>
					{(work) => (
						<li>
							<h2>Review {props.run.decisions.length + 1}</h2>
							<h3>Orchestrator's final message</h3>
							<WorkSummary work={work()} />
							<h3>Guard</h3>
							<p class="muted">
								{live(props.run)
									? "Review in progress. No decision yet."
									: "The run ended before the Guard decided."}
							</p>
						</li>
					)}
				</Show>
			</ol>
		</Show>
	);
}

/** A run's final report or decision history, refreshed while the run is live. */
function RunRecordPage(props: { store: AppStore; runId: string; record: "report" | "decisions" }): JSX.Element {
	const controller = new AbortController();
	const [run, setRun] = createSignal<AutomationRun>();
	const [loading, setLoading] = createSignal(true);
	const [error, setError] = createSignal<BannerItem>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	onCleanup(() => {
		controller.abort();
		clearTimeout(timer);
	});
	async function load() {
		let next: AutomationRun | undefined;
		try {
			const { runs } = await api.automations(controller.signal);
			if (controller.signal.aborted) return;
			next = runs.find((item) => item.id === props.runId);
			if (!next) throw new Error("Automation run not found.");
			if (props.record === "report" && next.report === undefined) throw new Error("Final report not found.");
			batch(() => {
				setRun(next);
				setError(undefined);
			});
		} catch (err) {
			if (!controller.signal.aborted) setError(errorBanner(err, () => setError(undefined)));
		} finally {
			if (!controller.signal.aborted) {
				setLoading(false);
				if (next && live(next)) timer = setTimeout(() => void load(), RECORD_POLL_MS);
			}
		}
	}
	onMount(() => void load());
	return (
		<div class="screen-fill">
			<Topbar store={props.store} active="automate" />
			<BannerRegion banners={error() ? [error()!] : []} />
			<main class="chat">
				<div class="chat-inner">
					<a href="#/automate">← Automate</a>
					<h1>{props.record === "report" ? "Final report" : "Decision history"}</h1>
					<p class="muted small">
						{run()?.name ?? run()?.draft.name ?? "Run"} · {props.runId} · read-only
					</p>
					<Show when={!loading()} fallback={<p class="muted">Loading record…</p>}>
						<Show when={run()}>
							{(current) => (
								<Switch>
									<Match when={props.record === "report"}>
										<MarkdownBody text={current().report ?? ""} />
									</Match>
									<Match when={props.record === "decisions"}>
										<DecisionHistory run={current()} />
									</Match>
								</Switch>
							)}
						</Show>
					</Show>
				</div>
			</main>
		</div>
	);
}

/**
 * Routes saved records to the shared transcript screens without opening a runtime.
 * A live Orchestrator or Guard opens in the normal Session view instead, read-only.
 */
export function AutomationRecordRoute(props: { store: AppStore; runId: string; record: string }): JSX.Element {
	const { runId, record } = props;
	if (record === "report" || record === "decisions") {
		return <RunRecordPage store={props.store} runId={runId} record={record} />;
	}
	const controller = new AbortController();
	const signal = controller.signal;
	const [loading, setLoading] = createSignal(true);
	const [error, setError] = createSignal<BannerItem>();
	const [entries, setEntries] = createSignal<TranscriptEntry[]>([]);
	const [title, setTitle] = createSignal<string>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	// Keep entries stable when a poll has nothing new, preserving transcript read state.
	let lastMessages: string | undefined;
	onCleanup(() => {
		controller.abort();
		clearTimeout(timer);
	});

	async function loadTranscript() {
		let running = false;
		let redirected = false;
		try {
			const result = await api.automationTranscript(runId, record, signal);
			if (signal.aborted) return;
			if (result.runtime) {
				redirected = true;
				props.store.rememberAutomationRuntime(result.runtime);
				props.store.navigate({ screen: "session", key: result.runtime.key }, { replace: true });
				return;
			}
			running = result.running;
			const messages = JSON.stringify(result.messages);
			batch(() => {
				setTitle(result.title);
				if (messages !== lastMessages) {
					lastMessages = messages;
					setEntries(messagesToEntries(result.messages as MessageLike[]));
				}
				setError(undefined);
			});
		} catch (err) {
			if (!signal.aborted && entries().length === 0) setError(errorBanner(err, () => setError(undefined)));
		} finally {
			if (!signal.aborted && !redirected) {
				setLoading(false);
				// While the run is live, the role can start (or restart) at any moment; follow it when it does.
				if (running) timer = setTimeout(() => void loadTranscript(), TRANSCRIPT_POLL_MS);
			}
		}
	}
	onMount(() => void loadTranscript());

	const archive: TranscriptArchive = {
		get title() {
			return record === "setup"
				? (title() ?? "Setup conversation")
				: record === "work"
					? "Orchestrator transcript"
					: `Guard ${Number(record.slice(6)) + 1} review`;
		},
		imageScope: { automation: { id: runId, ref: record } },
		get entries() {
			return entries();
		},
		get loading() {
			return loading();
		},
		get error() {
			return error();
		},
	};
	// In archive mode the screen keys only identify the transcript window.
	return record === "setup" ? (
		<SessionScreen store={props.store} sessionKey={runId} archive={archive} />
	) : (
		<SubagentScreen store={props.store} sessionKey={runId} agentId={record} archive={archive} />
	);
}
