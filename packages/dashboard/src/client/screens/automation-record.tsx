import { batch, createMemo, createSignal, type JSX, onCleanup, onMount, Show } from "solid-js";
import { api } from "../api.js";
import { type BannerItem, BannerRegion, Topbar } from "../components/common.js";
import { MarkdownBody } from "../components/transcript.js";
import { type AssistantEntry, type MessageLike, messagesToEntries, type TranscriptEntry } from "../state/reducer.js";
import type { AppStore } from "../state/store.js";
import { SessionScreen, type TranscriptArchive } from "./session.js";
import { SubagentScreen } from "./subagent.js";

/** Routes saved records to the shared transcript screens without opening a runtime. */
export function AutomationRecordRoute(props: { store: AppStore; runId: string; record: string }): JSX.Element {
	const { runId, record } = props;
	const controller = new AbortController();
	const signal = controller.signal;
	const [loading, setLoading] = createSignal(true);
	const [error, setError] = createSignal<BannerItem>();
	const showError = (err: unknown) =>
		setError({
			key: "automation-record",
			text: err instanceof Error ? err.message : String(err),
			tone: "error",
			onDismiss: () => setError(undefined),
		});
	onCleanup(() => controller.abort());

	if (record === "report") {
		const [report, setReport] = createSignal<string>();
		onMount(async () => {
			try {
				const { runs } = await api.automations(signal);
				if (signal.aborted) return;
				const run = runs.find((item) => item.id === runId);
				if (run?.report === undefined) throw new Error("Final report not found.");
				setReport(run.report);
			} catch (err) {
				if (!signal.aborted) showError(err);
			} finally {
				if (!signal.aborted) setLoading(false);
			}
		});
		return (
			<div class="screen-fill">
				<Topbar store={props.store} active="automate" />
				<BannerRegion banners={error() ? [error()!] : []} />
				<main class="chat">
					<div class="chat-inner">
						<a href="#/automate">← Automate</a>
						<h1>Final report</h1>
						<p class="muted small">Run {runId} · read-only</p>
						<Show when={!loading()} fallback={<p class="muted">Loading record…</p>}>
							<MarkdownBody text={report() ?? ""} />
						</Show>
					</div>
				</main>
			</div>
		);
	}

	const [savedEntries, setSavedEntries] = createSignal<TranscriptEntry[]>([]);
	const [title, setTitle] = createSignal<string>();
	const [partialEntry, setPartialEntry] = createSignal<AssistantEntry>();
	const entries = createMemo(() => {
		const partial = partialEntry();
		return partial ? [...savedEntries(), partial] : savedEntries();
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	let running = true;
	// Keep entries stable when a poll has nothing new, preserving transcript read state.
	let lastMessages: string | undefined;
	let lastPartial: string | undefined;
	onCleanup(() => clearTimeout(timer));

	async function loadTranscript() {
		try {
			const result = await api.automationTranscript(runId, record, signal);
			if (signal.aborted) return;
			running = result.running;
			const messages = JSON.stringify(result.messages);
			const partial = JSON.stringify(result.streamMessage);
			batch(() => {
				setTitle(result.title);
				if (messages !== lastMessages) {
					lastMessages = messages;
					setSavedEntries(messagesToEntries(result.messages as MessageLike[]));
				}
				if (partial !== lastPartial) {
					lastPartial = partial;
					const entry = result.streamMessage && messagesToEntries([result.streamMessage])[0];
					setPartialEntry(entry?.kind === "assistant" ? { ...entry, streaming: true } : undefined);
				}
				setError(undefined);
			});
		} catch (err) {
			if (!signal.aborted && entries().length === 0) showError(err);
		} finally {
			if (!signal.aborted) {
				setLoading(false);
				if (running) timer = setTimeout(() => void loadTranscript(), 1500);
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
		get streaming() {
			return Boolean(partialEntry());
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
