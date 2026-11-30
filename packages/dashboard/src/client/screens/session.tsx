/**
 * Session view — full-parity chat drill-in. Transcript, dock (tasks, subagent
 * strip, status line, composer with steer/follow-up modes + abort),
 * session bar with connection status, model/thinking switchers, extension-UI modals.
 */

import { createEffect, createMemo, createSignal, For, type JSX, onCleanup, onMount, Show } from "solid-js";
import type {
	CommandDto,
	ImageAttachmentDto,
	ModelInfoDto,
	PendingMessagesDto,
	PerformanceModelSummaryDto,
	PerformanceStatsDto,
	QueuedMessageDto,
	ResourcesDto,
	ScopedModelDto,
	SessionInfoDto,
	SessionStateDto,
	SessionStatsDto,
	SessionTreeNodeDto,
} from "../../shared/protocol.js";
import { MAX_TOTAL_IMAGE_BYTES } from "../../shared/protocol.js";
import { api } from "../api.js";
import { commandMatches, dispatchBuiltinCommand, parseDashboardBuiltin } from "../builtin-commands.js";
import { type BannerItem, BannerRegion, ConnectionIndicator, Modal } from "../components/common.js";
import {
	createFleetSidebarUi,
	FleetSidebar,
	FleetSidebarToggle,
	fleetSidebarOrder,
} from "../components/fleet-sidebar.js";
import { ResumeSessionModal, runtimeProjectChoices } from "../components/resume-session-modal.js";
import { MarkdownBody, Transcript, type TranscriptImageScope } from "../components/transcript.js";
import { composerTextareaMaxHeight } from "../composer-sizing.js";
import { isAbortError } from "../errors.js";
import { bindStickToBottom, createStickToBottom } from "../scrolling.js";
import {
	addComposerHistoryEntry,
	getComposerDraft,
	getComposerHistory,
	setComposerDraft,
} from "../state/composer-memory.js";
import type { AskUiQuestion, ExtensionUiRequest, SessionViewState, TranscriptEntry } from "../state/reducer.js";
import { type AppStore, findSessionRuntime } from "../state/store.js";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const UPLOAD_DIR_NAME = ".dreb-dashboard-uploads";

type ModelChoice = Pick<ModelInfoDto, "provider" | "id"> & Partial<Pick<ModelInfoDto, "name" | "reasoning">>;
type ModelScope = "scoped" | "all";

interface PendingImageAttachment {
	blob: Blob;
	mimeType: string;
	fileName: string;
	size: number;
	previewUrl: string;
}

interface UploadedFileAttachment {
	fileName: string;
	size: number;
	mimeType: string;
	path: string;
}

function modelLabel(model: SessionStateDto["model"] | undefined): string {
	return model ? `${model.provider}/${model.id}` : "—";
}

function modelTitle(model: (Pick<ModelInfoDto, "provider" | "id"> & { name?: string }) | undefined): string {
	if (!model) return "—";
	const id = `${model.provider}/${model.id}`;
	return model.name ? `${id} — ${model.name}` : id;
}

export function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

export function formatPerformanceIndicator(summary: PerformanceModelSummaryDto | undefined): string | undefined {
	if (!summary || summary.rolling.count < 3) return undefined;

	const arrows = { above: "↑", below: "↓", stable: "→" } as const;
	const deltaPercent = summary.delta.direction === "stable" ? 0 : Math.round(Math.abs(summary.delta.percentDelta));
	const medianDelta =
		summary.delta.recentCount >= 3 && summary.delta.baselineCount >= 3
			? ` · ${deltaPercent}% ${arrows[summary.delta.direction]} median [${summary.delta.baselineCount}]`
			: "";

	return `~${Math.round(summary.rolling.median)} tok/s [${summary.rolling.count}]${medianDelta}`;
}

export function performanceIndicatorForModel(
	performance: PerformanceStatsDto | undefined,
	model: Pick<ModelInfoDto, "provider" | "id"> | undefined,
): string | undefined {
	if (!model) return undefined;
	const summary = performance?.models.find((entry) => entry.provider === model.provider && entry.modelId === model.id);
	return formatPerformanceIndicator(summary);
}

function shortenPath(path: string): string {
	return path.replace(/^\/home\/[^/]+/, "~");
}

function joinPath(dir: string, name: string): string {
	return `${dir.replace(/\/+$/, "")}/${name}`;
}

function sanitizeUploadName(name: string): string {
	const trimmed = name.trim().replace(/[\\/\0]/g, "_");
	return trimmed && trimmed !== "." && trimmed !== ".." ? trimmed : "upload.bin";
}

function uniqueUploadName(file: File, index: number): string {
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	return `${stamp}-${index + 1}-${sanitizeUploadName(file.name || "upload.bin")}`;
}

function formatBytes(size: number): string {
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
	if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
	return `${(size / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function modelMatchesQuery(model: ModelChoice, query: string): boolean {
	return `${model.provider}/${model.id} ${model.name ?? ""}`.toLowerCase().includes(query);
}

function groupedModels(models: ModelChoice[]): Array<{ provider: string; models: ModelChoice[] }> {
	const groups = new Map<string, ModelChoice[]>();
	for (const model of models) {
		const group = groups.get(model.provider) ?? [];
		group.push(model);
		groups.set(model.provider, group);
	}
	return [...groups.entries()].map(([provider, group]) => ({ provider, models: group }));
}

export { composerTextareaMaxHeight };

export function autoGrowTextarea(textarea: HTMLTextAreaElement): void {
	textarea.style.height = "auto";
	const narrow = window.matchMedia?.("(max-width: 700px)")?.matches ?? false;
	const maxHeight = composerTextareaMaxHeight(window.innerHeight, narrow);
	const nextHeight = Math.min(textarea.scrollHeight, maxHeight);
	if (nextHeight > 0) textarea.style.height = `${nextHeight}px`;
	textarea.style.overflowY = textarea.scrollHeight > maxHeight ? "auto" : "hidden";
}

function ExtensionUiModal(props: {
	request: ExtensionUiRequest;
	onRespond: (response: Record<string, unknown>) => void;
}): JSX.Element {
	const [text, setText] = createSignal(props.request.prefill ?? "");
	const respond = (body: Record<string, unknown>) =>
		props.onRespond({ type: "extension_ui_response", id: props.request.id, ...body });

	return (
		<Modal
			title={props.request.title}
			onDismiss={() => respond({ cancelled: true })}
			actions={
				<Show when={props.request.method !== "select"}>
					<button type="button" class="btn btn-small" onClick={() => respond({ cancelled: true })}>
						cancel
					</button>
					<Show when={props.request.method === "confirm"}>
						<button type="button" class="btn btn-small btn-primary" onClick={() => respond({ confirmed: true })}>
							confirm
						</button>
					</Show>
					<Show when={props.request.method === "input" || props.request.method === "editor"}>
						<button type="button" class="btn btn-small btn-primary" onClick={() => respond({ value: text() })}>
							submit
						</button>
					</Show>
				</Show>
			}
		>
			<Show when={props.request.message}>
				<p style={{ "margin-bottom": "12px" }}>{props.request.message}</p>
			</Show>
			<Show when={props.request.method === "select"}>
				<div class="recent-projects">
					<For each={props.request.options ?? []}>
						{(option) => (
							<button type="button" onClick={() => respond({ value: option })}>
								{option}
							</button>
						)}
					</For>
				</div>
			</Show>
			<Show when={props.request.method === "input"}>
				<div class="field">
					<input
						type="text"
						value={text()}
						placeholder={props.request.placeholder}
						onInput={(e) => setText(e.currentTarget.value)}
					/>
				</div>
			</Show>
			<Show when={props.request.method === "editor"}>
				<div class="field">
					<textarea rows="8" value={text()} onInput={(e) => setText(e.currentTarget.value)} />
				</div>
			</Show>
		</Modal>
	);
}

interface AskDraft {
	selected: string[];
	customText: string;
}

/** True when the keyboard event targets a text input/textarea, so digit and
 * Enter shortcuts must defer to normal typing. */
function isTextEntryTarget(event: KeyboardEvent): boolean {
	const target = event.target as HTMLElement | null;
	const tag = target?.tagName;
	return tag === "INPUT" || tag === "TEXTAREA" || target?.isContentEditable === true;
}

/**
 * Render a single pending `ask_user` request's `questions[]` as a multi-question
 * wizard. Each question is a tab; when there are two or more questions a clickable
 * tab strip with answered-state markers plus a trailing Submit/review tab lets the
 * user move between them. A single-question request skips the strip and shows the
 * one panel with a submit button. Every panel stays mounted so typed answers and
 * selections persist while switching tabs.
 */
function AskWizard(props: {
	request: ExtensionUiRequest;
	onRespond: (response: Record<string, unknown>) => void;
	onStop: () => void;
	stopping: boolean;
}): JSX.Element {
	const questions = (): AskUiQuestion[] => props.request.questions ?? [];
	const count = () => questions().length;
	const hasReview = () => count() >= 2;

	// Ref to this wizard's root element. The window-level Enter shortcut uses it
	// to submit only when focus is inside THIS wizard's own field — never from the
	// Stop button or unrelated page inputs (model filter, rename) elsewhere.
	let wizardEl: HTMLElement | undefined;

	const [drafts, setDrafts] = createSignal<AskDraft[]>(questions().map(() => ({ selected: [], customText: "" })));
	// Re-seed drafts if the underlying question set changes shape (defensive —
	// ask requests serialize, so a wizard normally sees one stable request).
	createEffect(() => {
		const n = count();
		setDrafts((prev) => {
			if (prev.length === n) return prev;
			return questions().map((_, i) => prev[i] ?? { selected: [], customText: "" });
		});
	});

	// activeTab is 0..N-1 for question panels, or N (the review tab) when N>=2.
	const [activeTab, setActiveTab] = createSignal(0);
	const reviewing = () => hasReview() && activeTab() === count();

	const respond = (body: Record<string, unknown>) =>
		props.onRespond({ type: "extension_ui_response", id: props.request.id, ...body });

	const optionsFor = (index: number) => questions()[index]?.options ?? [];
	const allowFreeText = (index: number) => questions()[index]?.allowFreeText !== false;
	const isMultiSelect = (index: number) => questions()[index]?.multiSelect === true && optionsFor(index).length > 0;

	const setDraft = (index: number, updater: (draft: AskDraft) => AskDraft) =>
		setDrafts((prev) => prev.map((draft, i) => (i === index ? updater(draft) : draft)));

	const toggleOption = (index: number, option: string) => {
		setDraft(index, (draft) => {
			if (isMultiSelect(index)) {
				const selected = draft.selected.includes(option)
					? draft.selected.filter((value) => value !== option)
					: [...draft.selected, option];
				return { ...draft, selected };
			}
			return { ...draft, selected: [option] };
		});
	};

	const setCustomText = (index: number, text: string) => setDraft(index, (draft) => ({ ...draft, customText: text }));

	const isAnswered = (index: number) => {
		const draft = drafts()[index];
		if (!draft) return false;
		return draft.selected.length > 0 || draft.customText.trim().length > 0;
	};

	const chosenSummary = (index: number): string | undefined => {
		const draft = drafts()[index];
		if (!draft) return undefined;
		const parts = [...draft.selected];
		const text = draft.customText.trim();
		if (text) parts.push(text);
		return parts.length > 0 ? parts.join(", ") : undefined;
	};

	const stop = () => {
		if (!props.stopping) props.onStop();
	};

	const canSubmit = () => questions().every((question, index) => !question.required || isAnswered(index));
	const submit = () => {
		if (!canSubmit()) return;
		const answers = drafts().map((draft) => {
			const selected = draft.selected;
			const customText = draft.customText.trim() || undefined;
			const answered = selected.length > 0 || !!customText;
			return answered ? { selected, customText } : { selected: [], skipped: true };
		});
		respond({ answers });
	};

	// Keyboard: Esc stops the turn anywhere; 1-9 select/toggle the option at that
	// index in the active question; ←/→ or Tab move between tabs (when N>=2);
	// Enter submits a single-question wizard, but only from its own answer field —
	// not the Stop button, a textarea, or unrelated page inputs.
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key === "Escape") {
			event.preventDefault();
			stop();
			return;
		}
		if (event.key === "Enter" && count() === 1 && !reviewing()) {
			const target = event.target as HTMLElement | null;
			// Scope the Enter-to-submit shortcut to THIS wizard's own controls.
			// Buttons keep their native Enter-to-click behavior (so Enter on Stop
			// aborts the turn instead of submitting a skipped answer); textareas
			// insert newlines; and inputs elsewhere on the page (the model filter or
			// rename field) are left completely alone.
			if (target && wizardEl?.contains(target) && target.tagName !== "TEXTAREA" && target.tagName !== "BUTTON") {
				event.preventDefault();
				submit();
			}
			return;
		}
		if (hasReview() && (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Tab")) {
			// Never hijack navigation keys while a text field is focused: arrows must
			// move the caret and Tab must do its normal thing, not switch wizard tabs.
			if (isTextEntryTarget(event)) return;
			const last = count();
			const delta = event.key === "ArrowLeft" ? -1 : 1;
			event.preventDefault();
			setActiveTab((current) => {
				const next = current + delta;
				if (next < 0) return last;
				if (next > last) return 0;
				return next;
			});
			return;
		}
		if (!reviewing() && /^[1-9]$/.test(event.key) && !isTextEntryTarget(event)) {
			const index = activeTab();
			const options = optionsFor(index);
			const optionIndex = Number(event.key) - 1;
			if (optionIndex < options.length) {
				event.preventDefault();
				toggleOption(index, options[optionIndex]);
			}
		}
	};
	onMount(() => window.addEventListener("keydown", onKeyDown));
	onCleanup(() => window.removeEventListener("keydown", onKeyDown));

	// Optional visible countdown. `expiresAt` is the authoritative RPC-side
	// deadline and survives reload/resync/drill-in recovery. Fall back to a
	// local deadline for older runtimes that only send the original duration.
	const expiresAt =
		typeof props.request.expiresAt === "number"
			? props.request.expiresAt
			: props.request.timeout && props.request.timeout > 0
				? Date.now() + props.request.timeout
				: undefined;
	const secondsRemaining = () =>
		expiresAt === undefined ? 0 : Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
	const [remaining, setRemaining] = createSignal(secondsRemaining());
	if (expiresAt !== undefined) {
		let interval: ReturnType<typeof setInterval> | undefined;
		const updateCountdown = () => {
			const next = secondsRemaining();
			setRemaining(next);
			if (next <= 0) {
				if (interval !== undefined) clearInterval(interval);
				interval = undefined;
				stop();
			}
		};
		onMount(() => {
			updateCountdown();
			if (expiresAt > Date.now()) interval = setInterval(updateCountdown, 1000);
		});
		onCleanup(() => {
			if (interval !== undefined) clearInterval(interval);
		});
	}

	const renderQuestion = (question: AskUiQuestion, index: number): JSX.Element => (
		<div class="ask-question" role="tabpanel">
			<Show when={question.title}>
				<h4 class="ask-question-title">{question.title}</h4>
			</Show>
			<MarkdownBody text={question.question ?? ""} class="ask-question-body markdown-body" />
			<Show when={optionsFor(index).length > 0}>
				<fieldset class="ask-options">
					<legend class="ask-options-legend">Answer options</legend>
					<For each={optionsFor(index)}>
						{(option, optionIndex) => (
							<label class="ask-option" classList={{ selected: drafts()[index]?.selected.includes(option) }}>
								<span class="ask-option-index">{optionIndex() + 1}</span>
								{/* Single-select hides the native radio — the row highlight + trailing
								    ✔ carry the state; multi-select keeps a visible checkbox to signal
								    multi-pick. The input stays in the DOM for keyboard/AT support. */}
								<input
									type={isMultiSelect(index) ? "checkbox" : "radio"}
									class={isMultiSelect(index) ? undefined : "ask-option-input--hidden"}
									name={`ask-${props.request.id}-${index}`}
									checked={drafts()[index]?.selected.includes(option)}
									onChange={() => toggleOption(index, option)}
								/>
								<span class="ask-option-label">{option}</span>
								<Show when={drafts()[index]?.selected.includes(option)}>
									<span class="ask-option-check">✔</span>
								</Show>
							</label>
						)}
					</For>
				</fieldset>
			</Show>
			<Show when={allowFreeText(index)}>
				<div class="field ask-custom-field">
					<label class="ask-custom-label" for={`ask-custom-${props.request.id}-${index}`}>
						{question.freeTextLabel ?? (optionsFor(index).length > 0 ? "Or type your own answer" : "Your answer")}
					</label>
					<Show
						when={question.multiline}
						fallback={
							<input
								id={`ask-custom-${props.request.id}-${index}`}
								type="text"
								value={drafts()[index]?.customText ?? ""}
								placeholder="Type a different answer…"
								onInput={(e) => setCustomText(index, e.currentTarget.value)}
							/>
						}
					>
						<textarea
							id={`ask-custom-${props.request.id}-${index}`}
							rows="5"
							value={drafts()[index]?.customText ?? ""}
							onInput={(e) => setCustomText(index, e.currentTarget.value)}
						/>
					</Show>
				</div>
			</Show>
			<Show when={count() === 1}>
				<div class="ask-actions">
					<button type="button" class="btn btn-small btn-danger" disabled={props.stopping} onClick={stop}>
						{props.stopping ? "stopping…" : "■ stop agent"}
					</button>
					<button type="button" class="btn btn-small btn-primary" disabled={!canSubmit()} onClick={submit}>
						submit
					</button>
				</div>
			</Show>
		</div>
	);

	return (
		<section class="ask-wizard" aria-label={props.request.title} ref={wizardEl}>
			<header class="ask-wizard-header">
				<span class="ask-wizard-title">{props.request.title}</span>
				<Show when={expiresAt !== undefined}>
					<span class="ask-wizard-countdown"> (auto-stops in {remaining()}s)</span>
				</Show>
			</header>
			<Show when={hasReview()}>
				<div class="ask-tab-strip" role="tablist" aria-label="questions">
					<For each={questions()}>
						{(question, index) => (
							<button
								type="button"
								role="tab"
								class="ask-tab"
								aria-selected={activeTab() === index()}
								classList={{ selected: activeTab() === index(), answered: isAnswered(index()) }}
								onClick={() => setActiveTab(index())}
							>
								{index() + 1}. {question.title ?? question.question}
								{/* Answered state reads through label weight/color + this trailing
								    check rather than a terminal-style colored dot. */}
								<Show when={isAnswered(index())}>
									<span class="ask-tab-check" role="img" aria-label="answered">
										✓
									</span>
								</Show>
							</button>
						)}
					</For>
					<button
						type="button"
						role="tab"
						class="ask-tab ask-tab-submit"
						aria-selected={reviewing()}
						classList={{ selected: reviewing() }}
						onClick={() => setActiveTab(count())}
					>
						Submit
					</button>
				</div>
			</Show>
			<For each={questions()}>
				{(question, index) => (
					<div classList={{ "ask-tab-panel": true, hidden: activeTab() !== index() }}>
						{renderQuestion(question, index())}
					</div>
				)}
			</For>
			<Show when={hasReview()}>
				<div classList={{ "ask-tab-panel": true, hidden: !reviewing() }}>
					<div class="ask-review" role="tabpanel">
						<ul class="ask-review-list">
							<For each={questions()}>
								{(question, index) => (
									<li class="ask-review-item">
										<span class="ask-review-question">{question.title ?? question.question}</span>
										<Show
											when={chosenSummary(index())}
											fallback={<span class="ask-review-answer muted">(unanswered)</span>}
										>
											{(summary) => <span class="ask-review-answer">{summary()}</span>}
										</Show>
									</li>
								)}
							</For>
						</ul>
						<div class="ask-actions">
							<button type="button" class="btn btn-small btn-danger" disabled={props.stopping} onClick={stop}>
								{props.stopping ? "stopping…" : "cancel"}
							</button>
							<button type="button" class="btn btn-small btn-primary" disabled={!canSubmit()} onClick={submit}>
								Submit all
							</button>
						</div>
					</div>
				</div>
			</Show>
		</section>
	);
}

function LoadedContextModal(props: { resources?: ResourcesDto; error?: string; onClose: () => void }): JSX.Element {
	const section = (title: string, items: JSX.Element[]) => (
		<section class="context-section">
			<h3>{title}</h3>
			<Show when={items.length > 0} fallback={<p class="muted small">none</p>}>
				<ul>{items}</ul>
			</Show>
		</section>
	);

	return (
		<Modal title="loaded context" onDismiss={props.onClose}>
			<Show when={props.error}>
				<p class="pair-error">{props.error}</p>
			</Show>
			<Show when={props.resources} fallback={<p class="muted small">loading…</p>}>
				{(resources) => (
					<div class="context-modal-body">
						{section(
							"context files",
							resources().contextFiles.map((file) => <li title={file.path}>{shortenPath(file.path)}</li>),
						)}
						{section(
							"skills",
							resources().skills.map((skill) => (
								<li>
									<span>{skill.name}</span>
									<Show when={skill.description}>
										<span class="muted"> — {skill.description}</span>
									</Show>
								</li>
							)),
						)}
						{section(
							"extensions",
							resources().extensions.map((extension) => (
								<li title={extension.path}>
									<span>{extension.name ?? "extension"}</span>
									<span class="muted"> — {shortenPath(extension.path)}</span>
								</li>
							)),
						)}
						{section(
							"prompt templates",
							resources().promptTemplates.map((template) => <li>{template.name}</li>),
						)}
						<Show when={resources().systemPromptPresent}>
							<p class="muted small">system prompt: custom</p>
						</Show>
					</div>
				)}
			</Show>
		</Modal>
	);
}

function ModelSelectorModal(props: {
	sessionKey: string;
	state?: SessionStateDto;
	initialFilter?: string;
	onClose: () => void;
	onSelected: (result: {
		model: { provider: string; id: string };
		thinkingLevel: string;
		availableThinkingLevels: string[];
		settingsRevision: number;
	}) => void;
}): JSX.Element {
	const [models, setModels] = createSignal<ModelInfoDto[]>([]);
	const [filter, setFilter] = createSignal(props.initialFilter ?? "");
	const [scope, setScope] = createSignal<ModelScope>((props.state?.scopedModels?.length ?? 0) > 0 ? "scoped" : "all");
	const [error, setError] = createSignal<string>();

	onMount(async () => {
		try {
			const { models } = await api.models(props.sessionKey);
			setModels(models);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		}
	});

	const scopedModels = createMemo<ModelChoice[]>(() =>
		(props.state?.scopedModels ?? []).map((model: ScopedModelDto) => ({
			provider: model.provider,
			id: model.id,
			name: model.name,
			reasoning: model.reasoning,
		})),
	);
	const hasScoped = () => scopedModels().length > 0;
	const activeModels = () => (scope() === "scoped" && hasScoped() ? scopedModels() : models());
	const filteredGroups = createMemo(() => {
		const q = filter().toLowerCase();
		return groupedModels(
			activeModels()
				.filter((model) => !q || modelMatchesQuery(model, q))
				.slice(0, 100),
		);
	});
	const isCurrent = (model: ModelChoice) =>
		props.state?.model?.provider === model.provider && props.state?.model?.id === model.id;

	async function selectModel(model: ModelChoice) {
		try {
			const selected = await api.setModel(props.sessionKey, model.provider, model.id);
			props.onSelected(selected);
			props.onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		}
	}

	return (
		<Modal title="select model" onDismiss={props.onClose} class="model-picker-modal">
			<Show when={hasScoped()}>
				<div class="model-scope-tabs" role="tablist" aria-label="model scope">
					<button
						type="button"
						role="tab"
						aria-selected={scope() === "scoped"}
						classList={{ selected: scope() === "scoped" }}
						onClick={() => setScope("scoped")}
					>
						scoped
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={scope() === "all"}
						classList={{ selected: scope() === "all" }}
						onClick={() => setScope("all")}
					>
						all
					</button>
				</div>
			</Show>
			<div class="field" style={{ "margin-bottom": "8px" }}>
				<input
					type="text"
					placeholder="search models…"
					value={filter()}
					onInput={(e) => setFilter(e.currentTarget.value)}
				/>
			</div>
			<Show when={error()}>
				<p class="pair-error">{error()}</p>
			</Show>
			<div class="model-list session-model-list" style={{ "max-height": "320px" }}>
				<Show when={filteredGroups().length > 0} fallback={<p class="muted small">No matching models.</p>}>
					<For each={filteredGroups()}>
						{(group) => (
							<section class="model-provider-group">
								<div class="model-provider-heading">{group.provider}</div>
								<For each={group.models}>
									{(model) => (
										<button
											type="button"
											class="model-row"
											classList={{ current: isCurrent(model) }}
											title={modelTitle(model)}
											onClick={() => selectModel(model)}
										>
											<span class="model-current">{isCurrent(model) ? "✓" : ""}</span>
											<span class="model-id">{model.id}</span>
											<Show when={model.name}>
												<span class="model-name">{model.name}</span>
											</Show>
											<span class="model-provider-badge">{model.provider}</span>
											<Show when={model.reasoning}>
												<span class="model-reasoning">think</span>
											</Show>
										</button>
									)}
								</For>
							</section>
						)}
					</For>
				</Show>
			</div>
		</Modal>
	);
}

function flattenTree(nodes: readonly SessionTreeNodeDto[]): Array<{ node: SessionTreeNodeDto; depth: number }> {
	const flattened: Array<{ node: SessionTreeNodeDto; depth: number }> = [];
	const stack = [...nodes].reverse().map((node) => ({ node, depth: 0 }));
	while (stack.length > 0) {
		const current = stack.pop();
		if (!current) break;
		flattened.push(current);
		for (let index = current.node.children.length - 1; index >= 0; index -= 1) {
			stack.push({ node: current.node.children[index], depth: current.depth + 1 });
		}
	}
	return flattened;
}

function TreeModal(props: {
	roots: SessionTreeNodeDto[];
	leafId: string | null;
	loading: boolean;
	error?: string;
	onClose: () => void;
	onNavigate: (id: string) => void;
}): JSX.Element {
	return (
		<Modal title="session tree" onDismiss={props.onClose}>
			<Show when={props.error}>
				<p class="pair-error">{props.error}</p>
			</Show>
			<Show
				when={props.roots.length > 0}
				fallback={<p class="muted small">{props.loading ? "loading tree…" : "No session entries yet."}</p>}
			>
				<div class="fork-message-list">
					<For each={flattenTree(props.roots)}>
						{({ node, depth }) => (
							<button
								type="button"
								class="fork-message"
								disabled={node.id === props.leafId}
								style={{ "padding-left": `${12 + depth * 18}px` }}
								onClick={() => props.onNavigate(node.id)}
							>
								<span class="fork-entry-id">{node.id.slice(0, 8)}</span>
								<span>{node.label ?? (node.preview || node.type)}</span>
								<Show when={node.id === props.leafId}>
									<span class="muted small">current</span>
								</Show>
							</button>
						)}
					</For>
				</div>
			</Show>
		</Modal>
	);
}

function ResumeModal(props: {
	sessions: SessionInfoDto[];
	loading: boolean;
	error?: string;
	onClose: () => void;
	onResume: (path: string) => void;
}): JSX.Element {
	return (
		<Modal title="resume session" onDismiss={props.onClose}>
			<Show when={props.error}>
				<p class="pair-error">{props.error}</p>
			</Show>
			<Show
				when={props.sessions.length > 0}
				fallback={<p class="muted small">{props.loading ? "loading sessions…" : "No other sessions found."}</p>}
			>
				<div class="fork-message-list">
					<For each={props.sessions}>
						{(item) => (
							<button type="button" class="fork-message" onClick={() => props.onResume(item.path)}>
								<span>{item.name ?? (item.firstMessage || item.path)}</span>
								<span class="muted small">{item.messageCount} messages</span>
							</button>
						)}
					</For>
				</div>
			</Show>
		</Modal>
	);
}

function ImportModal(props: {
	initialPath: string;
	error?: string;
	onClose: () => void;
	onImport: (path: string) => void;
}): JSX.Element {
	const [path, setPath] = createSignal(props.initialPath);
	return (
		<Modal
			title="import session"
			onDismiss={props.onClose}
			actions={
				<>
					<button type="button" class="btn btn-small" onClick={props.onClose}>
						cancel
					</button>
					<button
						type="button"
						class="btn btn-small btn-primary"
						disabled={!path().trim()}
						onClick={() => props.onImport(path().trim())}
					>
						import and replace
					</button>
				</>
			}
		>
			<p class="muted small">Replace the current session with a JSONL session file.</p>
			<div class="field">
				<input
					type="text"
					value={path()}
					placeholder="/path/to/session.jsonl"
					onInput={(e) => setPath(e.currentTarget.value)}
				/>
			</div>
			<Show when={props.error}>
				<p class="pair-error">{props.error}</p>
			</Show>
		</Modal>
	);
}

/** A read-only saved transcript, independent of the runtime store. */
export interface TranscriptArchive {
	title: string;
	entries: TranscriptEntry[];
	imageScope: TranscriptImageScope;
	loading: boolean;
	error?: BannerItem;
}

/** Display name for an automation role's live session. */
export function automationRoleLabel(role: "orchestrator" | "guard" | undefined): string | undefined {
	return role === "guard" ? "Guard" : role === "orchestrator" ? "Orchestrator" : undefined;
}

export function SessionScreen(props: {
	store: AppStore;
	sessionKey: string;
	archive?: TranscriptArchive;
}): JSX.Element {
	const archive = props.archive;
	const session = (): SessionViewState | undefined => (archive ? undefined : props.store.sessions[props.sessionKey]);
	const runtime = createMemo(() =>
		archive ? undefined : findSessionRuntime(props.sessionKey, props.store.sessions, props.store.fleet()),
	);
	const automationSetup = () => {
		const route = props.store.route();
		return route.screen === "session" && route.automationSetup === true;
	};
	const availableThinkingLevels = createMemo(() => runtime()?.state.availableThinkingLevels ?? ["off"]);

	const [composerText, setComposerText] = createSignal(archive ? "" : (getComposerDraft(props.sessionKey) ?? ""));
	const [sendMode, setSendMode] = createSignal<"steer" | "follow_up">("steer");
	const [stopping, setStopping] = createSignal(false);
	const [stoppingRuntime, setStoppingRuntime] = createSignal(false);
	const [showModelSelector, setShowModelSelector] = createSignal(false);
	const [modelFilter, setModelFilter] = createSignal("");
	const [showOverflow, setShowOverflow] = createSignal(false);
	const [topChromeCollapsed, setTopChromeCollapsed] = createSignal(false);
	const [bottomDockCollapsed, setBottomDockCollapsed] = createSignal(false);
	const [showCompactModal, setShowCompactModal] = createSignal(false);
	const [showRenameModal, setShowRenameModal] = createSignal(false);
	const [showContextModal, setShowContextModal] = createSignal(false);
	const [fallbackDismissed, setFallbackDismissed] = createSignal(false);
	const [actionError, setActionError] = createSignal<string>();
	const [actionNotice, setActionNotice] = createSignal<string>();
	const [elapsed, setElapsed] = createSignal(0);
	const [stats, setStats] = createSignal<SessionStatsDto>();
	const [performance, setPerformance] = createSignal<PerformanceStatsDto>();
	const [branch, setBranch] = createSignal<string | null>();
	const [dailyCost, setDailyCost] = createSignal<{ cost: number; main: number; subagent: number }>();
	const [commands, setCommands] = createSignal<CommandDto[]>([]);
	const [commandMenuClosed, setCommandMenuClosed] = createSignal(false);
	const [commandSelection, setCommandSelection] = createSignal(0);
	const [resources, setResources] = createSignal<ResourcesDto>();
	const [resourcesError, setResourcesError] = createSignal<string>();
	const [pendingMessages, setPendingMessages] = createSignal<PendingMessagesDto>({ steering: [], followUp: [] });
	const [imageAttachments, setImageAttachments] = createSignal<PendingImageAttachment[]>([]);
	const [fileAttachments, setFileAttachments] = createSignal<UploadedFileAttachment[]>([]);
	const [historyIndex, setHistoryIndex] = createSignal<number>();
	const [showForkModal, setShowForkModal] = createSignal(false);
	const [forkMessages, setForkMessages] = createSignal<
		Array<{ entryId: string; text: string; role: "user" | "assistant" }>
	>([]);
	const [forkError, setForkError] = createSignal<string>();
	const [showTreeModal, setShowTreeModal] = createSignal(false);
	const [treeRoots, setTreeRoots] = createSignal<SessionTreeNodeDto[]>([]);
	const [treeLeafId, setTreeLeafId] = createSignal<string | null>(null);
	const [treeLoading, setTreeLoading] = createSignal(false);
	const [treeError, setTreeError] = createSignal<string>();
	const [showResumeModal, setShowResumeModal] = createSignal(false);
	const [showClosedResumeModal, setShowClosedResumeModal] = createSignal(false);
	const [resumeSessions, setResumeSessions] = createSignal<SessionInfoDto[]>([]);
	const [resumeLoading, setResumeLoading] = createSignal(false);
	const [resumeError, setResumeError] = createSignal<string>();
	const [showImportModal, setShowImportModal] = createSignal(false);
	const [importPath, setImportPath] = createSignal("");
	const [importError, setImportError] = createSignal<string>();
	const [showStatsPopover, setShowStatsPopover] = createSignal(false);
	const [statsPopoverError, setStatsPopoverError] = createSignal<string>();

	// Fleet sidebar: the other live sessions beside the transcript. Desktop
	// collapse is the persisted preference; mobile is a transient overlay
	// drawer (always starts closed). Hidden entirely when no other live
	// sessions exist.
	const sidebar = createFleetSidebarUi();
	const sidebarEntries = createMemo(() =>
		archive
			? []
			: fleetSidebarOrder(props.store.fleet().runtimes.filter((runtime) => runtime.key !== props.sessionKey)),
	);
	const hasSidebar = () => sidebarEntries().length > 0;
	createEffect(() => {
		if (!hasSidebar()) sidebar.close();
	});

	let chatRef: HTMLDivElement | undefined;
	let chatInnerRef: HTMLDivElement | undefined;
	let composerRef: HTMLTextAreaElement | undefined;
	let genericFileInputRef: HTMLInputElement | undefined;
	let imageFileInputRef: HTMLInputElement | undefined;
	let statsPopoverRef: HTMLDivElement | undefined;
	let disposed = false;
	const hydration = new AbortController();
	onCleanup(() => {
		disposed = true;
		hydration.abort();
	});
	let runtimeDetailsRequestGeneration = 0;

	const closed = () => session()?.closed;
	// The automation runs Orchestrator and Guard sessions. Show them like any session, read-only.
	const automationRole = () => runtime()?.automationRole ?? closed()?.automationRole;
	const readOnly = () => !!archive || !!automationRole();
	const streaming = () => !closed() && (session()?.streaming ?? false);
	const compacting = () => !closed() && (session()?.compacting ?? false);
	const parentPaused = () => (session()?.statusEntries ?? []).some((s) => s.key === "paused");
	const anyLiveAgent = () => Object.values(session()?.backgroundAgents ?? {}).some((a) => a.status === "running");
	// Show stop controls whenever anything is stoppable — streaming, compacting,
	// or the parent is paused waiting on still-running background agents. TUI ESC
	// halts all of these; the dashboard stop button must reach the same states
	// (a mid-turn refresh or a paused-on-subagents parent must not hide it).
	const showStopControls = () => !closed() && (streaming() || compacting() || parentPaused() || anyLiveAgent());
	const abortableStatuses = () =>
		closed()
			? []
			: (session()?.statusEntries ?? []).filter((entry) => entry.key === "compaction" || entry.key === "retry");
	const stickToBottom = createStickToBottom({ scroller: () => chatRef });

	async function refreshRuntimeDetails(includeDailyCost = false) {
		if (disposed || closed()) return;
		const requestGeneration = ++runtimeDetailsRequestGeneration;
		const [statsResult, performanceResult, branchResult] = await Promise.allSettled([
			props.store.refreshRuntimeStats(props.sessionKey),
			api.performance(props.sessionKey),
			api.branch(props.sessionKey),
		] as const);
		const dailyCostResult = includeDailyCost ? await Promise.allSettled([api.dailyCost()] as const) : undefined;
		if (disposed || closed() || requestGeneration !== runtimeDetailsRequestGeneration) return;
		if (statsResult.status === "fulfilled") setStats(statsResult.value);
		if (performanceResult.status === "fulfilled") setPerformance(performanceResult.value);
		if (branchResult.status === "fulfilled") setBranch(branchResult.value.branch);
		if (dailyCostResult?.[0]?.status === "fulfilled") setDailyCost(dailyCostResult[0].value);
		const rejected = [statsResult, performanceResult, branchResult, ...(dailyCostResult ?? [])].find(
			(result) => result.status === "rejected",
		);
		if (rejected?.status === "rejected") {
			setActionError(rejected.reason instanceof Error ? rejected.reason.message : String(rejected.reason));
		}
	}

	async function fetchCommands() {
		if (closed()) return;
		try {
			const { commands } = await api.commands(props.sessionKey);
			if (!disposed) setCommands(commands);
		} catch (err) {
			if (!disposed && !closed()) setActionError(err instanceof Error ? err.message : String(err));
		}
	}

	async function openContextModal() {
		setShowContextModal(true);
		setResourcesError(undefined);
		try {
			setResources(await api.resources(props.sessionKey));
		} catch (err) {
			setResourcesError(err instanceof Error ? err.message : String(err));
		}
	}

	async function refreshPendingMessages() {
		if (archive || disposed || closed()) return;
		// Always ask the runtime — never gate on the fleet's pendingMessageCount.
		// The fleet snapshot only refreshes on agent start/end, so a steer/follow-up
		// submitted mid-turn would be invisible if we trusted the stale count.
		try {
			setPendingMessages(await api.pending(props.sessionKey));
		} catch (err) {
			if (!closed()) setActionError(err instanceof Error ? err.message : String(err));
		}
	}

	// Keep a question visible until the server accepts its response. Removing it
	// before the POST succeeds would leave an unreachable RPC promise on network
	// or authentication failure. The in-flight set also prevents duplicate sends.
	const uiResponsesInFlight = new Set<string>();
	const respondToUiRequest = async (response: Record<string, unknown>) => {
		const id = typeof response.id === "string" ? response.id : undefined;
		if (id && uiResponsesInFlight.has(id)) return;
		if (id) uiResponsesInFlight.add(id);
		try {
			await api.extensionUiResponse(props.sessionKey, response);
			if (id && props.store.sessions[props.sessionKey] && !closed())
				props.store.resolveUiRequest(props.sessionKey, id);
		} catch (err) {
			setActionError(err instanceof Error ? err.message : String(err));
		} finally {
			if (id) uiResponsesInFlight.delete(id);
		}
	};

	function bytesFromBase64(data: string): Uint8Array<ArrayBuffer> {
		const binary = atob(data);
		return Uint8Array.from(binary, (char) => char.charCodeAt(0));
	}

	function bytesToBase64(bytes: Uint8Array): string {
		let binary = "";
		const chunkSize = 0x8000;
		for (let offset = 0; offset < bytes.length; offset += chunkSize) {
			binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
		}
		return btoa(binary);
	}

	async function blobToBase64(blob: Blob): Promise<string> {
		return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
	}

	function revokeImageAttachment(image: PendingImageAttachment): void {
		URL.revokeObjectURL(image.previewUrl);
	}

	function clearImageAttachments(): void {
		for (const image of imageAttachments()) revokeImageAttachment(image);
		setImageAttachments([]);
	}

	function removeImageAttachment(indexToRemove: number): void {
		setImageAttachments((current) => {
			const removed = current[indexToRemove];
			if (removed) revokeImageAttachment(removed);
			return current.filter((_, index) => index !== indexToRemove);
		});
	}

	function assertTotalImageBytes(extraBytes: number): void {
		const currentBytes = imageAttachments().reduce((sum, image) => sum + image.size, 0);
		if (currentBytes + extraBytes > MAX_TOTAL_IMAGE_BYTES) {
			throw new Error(`Images too large: total inline images exceed ${formatBytes(MAX_TOTAL_IMAGE_BYTES)}`);
		}
	}

	function imageAttachmentFromBlob(blob: Blob, mimeType: string, fileName: string): PendingImageAttachment {
		return {
			blob,
			mimeType,
			fileName,
			size: blob.size,
			previewUrl: URL.createObjectURL(blob),
		};
	}

	function imageAttachmentFromQueuedImage(
		image: ImageAttachmentDto,
		messageIndex: number,
		imageIndex: number,
	): PendingImageAttachment {
		const bytes = bytesFromBase64(image.data);
		const blob = new Blob([bytes], { type: image.mimeType });
		return imageAttachmentFromBlob(blob, image.mimeType, `queued-image-${messageIndex + 1}-${imageIndex + 1}`);
	}

	function queuedMessagesFromPending(pending: PendingMessagesDto): QueuedMessageDto[] {
		return [
			...(pending.steeringMessages ?? pending.steering.map((text): QueuedMessageDto => ({ text }))),
			...(pending.followUpMessages ?? pending.followUp.map((text): QueuedMessageDto => ({ text }))),
		];
	}

	function imageAttachmentsFromQueuedMessages(queuedMessages: QueuedMessageDto[]): PendingImageAttachment[] {
		const images: PendingImageAttachment[] = [];
		for (const [messageIndex, message] of queuedMessages.entries()) {
			for (const [imageIndex, image] of (message.images ?? []).entries()) {
				images.push(imageAttachmentFromQueuedImage(image, messageIndex, imageIndex));
			}
		}
		return images;
	}

	function revokeImageAttachments(images: PendingImageAttachment[]): void {
		for (const image of images) revokeImageAttachment(image);
	}

	function restoreQueuedText(queuedMessages: QueuedMessageDto[]): void {
		const queuedText = queuedMessages.map((message) => message.text).join("\n\n");
		// TUI parity: prepend the dequeued messages to whatever is already typed
		// rather than clobbering the composer.
		const current = composerText();
		setComposerText([queuedText, current].filter((t) => t.trim()).join("\n\n"));
	}

	async function restorePendingToComposer() {
		const preflightImages: PendingImageAttachment[] = [];
		try {
			const snapshot = await api.pending(props.sessionKey);
			if (disposed || closed()) return;
			preflightImages.push(...imageAttachmentsFromQueuedMessages(queuedMessagesFromPending(snapshot)));
			assertTotalImageBytes(preflightImages.reduce((sum, image) => sum + image.size, 0));
		} catch (err) {
			revokeImageAttachments(preflightImages);
			setActionError(err instanceof Error ? err.message : String(err));
			return;
		}
		revokeImageAttachments(preflightImages);

		const dequeuedImages: PendingImageAttachment[] = [];
		let imagesCommitted = false;
		try {
			const cleared = await api.dequeue(props.sessionKey);
			if (disposed || closed()) return;
			const queuedMessages = queuedMessagesFromPending(cleared);
			setPendingMessages({ steering: [], followUp: [], steeringMessages: [], followUpMessages: [] });
			restoreQueuedText(queuedMessages);
			try {
				dequeuedImages.push(...imageAttachmentsFromQueuedMessages(queuedMessages));
				assertTotalImageBytes(dequeuedImages.reduce((sum, image) => sum + image.size, 0));
			} catch (err) {
				throw new Error(
					`Queued image restore failed after restoring text: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			if (dequeuedImages.length > 0) {
				setImageAttachments((currentImages) => [...dequeuedImages, ...currentImages]);
				imagesCommitted = true;
			}
			queueMicrotask(() => composerRef?.focus());
		} catch (err) {
			if (!imagesCommitted) revokeImageAttachments(dequeuedImages);
			setActionError(err instanceof Error ? err.message : String(err));
		}
	}

	function imageAttachmentFromFile(file: File): PendingImageAttachment {
		if (!file.type.startsWith("image/")) throw new Error(`Not an image: ${file.name || file.type}`);
		if (file.size > MAX_IMAGE_BYTES) throw new Error(`Image too large: ${file.name || file.type} exceeds 10MB`);
		return imageAttachmentFromBlob(file, file.type, file.name || "image");
	}

	async function addImageFiles(files: Iterable<File>) {
		const selected = [...files];
		if (selected.length === 0) return;
		const next: PendingImageAttachment[] = [];
		try {
			for (const file of selected) {
				if (!file.type.startsWith("image/")) throw new Error(`Not an image: ${file.name || file.type}`);
				if (file.size > MAX_IMAGE_BYTES) throw new Error(`Image too large: ${file.name || file.type} exceeds 10MB`);
			}
			assertTotalImageBytes(selected.reduce((sum, file) => sum + file.size, 0));
			for (const file of selected) next.push(imageAttachmentFromFile(file));
			setImageAttachments((current) => [...current, ...next]);
		} catch (err) {
			for (const image of next) revokeImageAttachment(image);
			setActionError(err instanceof Error ? err.message : String(err));
		}
	}

	async function ensureUploadDir(cwd: string): Promise<string> {
		const dir = joinPath(cwd, UPLOAD_DIR_NAME);
		try {
			await api.listFiles(dir);
			return dir;
		} catch {
			await api.mkdir(cwd, UPLOAD_DIR_NAME);
			return dir;
		}
	}

	async function addGenericFiles(files: Iterable<File>) {
		const selected = [...files];
		if (selected.length === 0) return;
		const cwd = runtime()?.cwd;
		if (!cwd) {
			setActionError("Cannot attach files until the runtime is loaded.");
			return;
		}
		setActionError(undefined);
		try {
			const uploadDir = await ensureUploadDir(cwd);
			const uploaded: UploadedFileAttachment[] = [];
			for (const [index, file] of selected.entries()) {
				if (disposed || closed()) return;
				const uploadName = uniqueUploadName(file, index);
				const result = await api.upload(uploadDir, new File([file], uploadName, { type: file.type }), false);
				uploaded.push({
					fileName: file.name || uploadName,
					size: file.size,
					mimeType: file.type || "application/octet-stream",
					path: result.path,
				});
			}
			if (!disposed && !closed()) setFileAttachments((current) => [...current, ...uploaded]);
		} catch (err) {
			setActionError(err instanceof Error ? err.message : String(err));
		}
	}

	async function openTreeModal() {
		setShowTreeModal(true);
		setTreeError(undefined);
		setTreeRoots([]);
		setTreeLoading(true);
		try {
			const tree = await api.tree(props.sessionKey);
			setTreeRoots(tree.roots);
			setTreeLeafId(tree.leafId);
		} catch (err) {
			setTreeError(err instanceof Error ? err.message : String(err));
		} finally {
			setTreeLoading(false);
		}
	}

	async function navigateTree(targetId: string) {
		setTreeError(undefined);
		try {
			const result = await api.navigateTree(props.sessionKey, targetId);
			if (result.cancelled || disposed || closed()) return;
			if (result.editorText) setComposerText(result.editorText);
			await props.store.hydrateSession(props.sessionKey, hydration.signal);
			setShowTreeModal(false);
		} catch (err) {
			setTreeError(err instanceof Error ? err.message : String(err));
		}
	}

	async function openResumeModal() {
		setShowResumeModal(true);
		setResumeError(undefined);
		setResumeSessions([]);
		setResumeLoading(true);
		try {
			setResumeSessions((await api.runtimeSessions(props.sessionKey)).sessions);
		} catch (err) {
			setResumeError(err instanceof Error ? err.message : String(err));
		} finally {
			setResumeLoading(false);
		}
	}

	async function resumeSession(path: string) {
		setResumeError(undefined);
		try {
			const result = await api.resume(props.sessionKey, path);
			if (result.cancelled || disposed || closed()) return;
			await props.store.hydrateSession(props.sessionKey, hydration.signal);
			await props.store.refreshDiskSessions();
			setShowResumeModal(false);
		} catch (err) {
			setResumeError(err instanceof Error ? err.message : String(err));
		}
	}

	async function importSession(path: string) {
		setImportError(undefined);
		try {
			const result = await api.importJsonl(props.sessionKey, path);
			if (result.cancelled || disposed || closed()) return;
			await props.store.hydrateSession(props.sessionKey, hydration.signal);
			await props.store.refreshDiskSessions();
			setShowImportModal(false);
		} catch (err) {
			setImportError(err instanceof Error ? err.message : String(err));
		}
	}

	async function openForkModal() {
		setShowForkModal(true);
		setForkError(undefined);
		setForkMessages([]);
		try {
			const { messages } = await api.forkMessages(props.sessionKey);
			setForkMessages(messages);
		} catch (err) {
			setForkError(err instanceof Error ? err.message : String(err));
		}
	}

	// Shared completion for both fork flows: run the fork action, inform the user
	// (keeping the modal open) if no branch was created, otherwise pre-fill the
	// composer when the action returns re-ask text, refresh, and close.
	async function finishFork(action: () => Promise<{ cancelled: boolean; text?: string }>, cancelMessage: string) {
		setForkError(undefined);
		try {
			const result = await action();
			if (disposed || closed()) return;
			if (result.cancelled) {
				setForkError(cancelMessage);
				return;
			}
			// Only user (re-ask) forks return text; assistant forks return "" and must
			// not clobber whatever the user has already typed into the composer.
			if (result.text) setComposerText(result.text);
			await props.store.hydrateSession(props.sessionKey, hydration.signal);
			await props.store.refreshDiskSessions();
			setShowForkModal(false);
		} catch (err) {
			setForkError(err instanceof Error ? err.message : String(err));
		}
	}

	const selectForkMessage = (entryId: string) =>
		finishFork(() => api.fork(props.sessionKey, entryId), "Fork cancelled — no new branch was created.");

	async function openStatsPopover() {
		if (closed()) return;
		setShowStatsPopover(true);
		setStatsPopoverError(undefined);
		try {
			setStats(await api.stats(props.sessionKey));
		} catch (err) {
			setStatsPopoverError(err instanceof Error ? err.message : String(err));
		}
	}

	onMount(() => {
		if (archive) return;
		if (!closed()) {
			props.store.hydrateSession(props.sessionKey, hydration.signal).catch((err) => {
				if ((hydration.signal.aborted && isAbortError(err)) || closed()) return;
				setActionError(err instanceof Error ? err.message : String(err));
			});
		}
		void refreshRuntimeDetails(true);
		void fetchCommands();
		void refreshPendingMessages();
		const detailTimer = setInterval(() => void refreshRuntimeDetails(false), 5000);
		onCleanup(() => clearInterval(detailTimer));
	});

	const closeStatsPopover = (event: MouseEvent) => {
		if (!showStatsPopover()) return;
		const target = event.target as Node | null;
		if (target && statsPopoverRef?.contains(target)) return;
		setShowStatsPopover(false);
	};
	const closeStatsPopoverOnEscape = (event: KeyboardEvent) => {
		if (event.key === "Escape") setShowStatsPopover(false);
	};
	if (!archive) {
		document.addEventListener("mousedown", closeStatsPopover);
		document.addEventListener("keydown", closeStatsPopoverOnEscape);
		onCleanup(() => {
			document.removeEventListener("mousedown", closeStatsPopover);
			document.removeEventListener("keydown", closeStatsPopoverOnEscape);
		});

		// Elapsed timer for the status line.
		const timer = setInterval(() => {
			const since = session()?.workingSince;
			setElapsed(since ? Math.floor((Date.now() - since) / 1000) : 0);
		}, 1000);
		onCleanup(() => {
			clearInterval(timer);
			clearImageAttachments();
		});
	}
	onCleanup(() => stickToBottom.dispose());

	createEffect(() => {
		if (!closed()) return;
		setShowModelSelector(false);
		setShowCompactModal(false);
		setShowRenameModal(false);
		setShowContextModal(false);
		setShowForkModal(false);
		setShowTreeModal(false);
		setShowResumeModal(false);
		setShowImportModal(false);
		setShowOverflow(false);
		setBottomDockCollapsed(false);
	});

	// Composer prefill from set_editor_text / fork.
	createEffect(() => {
		const prefill = session()?.composerPrefill;
		if (prefill) setComposerText(prefill);
	});

	createEffect(() => {
		composerText();
		if (composerRef) queueMicrotask(() => composerRef && autoGrowTextarea(composerRef));
	});

	// Stick-to-bottom autoscroll: revisions bump on every applied envelope,
	// including in-place streaming text deltas (entries.length alone only
	// fires when a new entry appends — i.e. after completion).
	createEffect(() => {
		if (archive) {
			archive.entries;
		} else {
			props.store.revisions[props.sessionKey];
			session()?.entries.length;
		}
		stickToBottom.notifyContentChanged();
	});

	// Re-pin when transcript content grows asynchronously (e.g. late syntax
	// highlighting of a long tool output) without a new envelope, and when the
	// scroll viewport itself resizes (tasks list / subagent strip toggling, the
	// composer textarea auto-growing) — those change clientHeight with no content
	// change and no scroll event, so nothing else would re-pin.
	onMount(() => {
		stickToBottom.observeContent(chatInnerRef);
		stickToBottom.observeViewport(chatRef);
		if (chatRef) onCleanup(bindStickToBottom(stickToBottom, chatRef, { keyboard: "window" }));
	});

	let wasStreaming = false;
	createEffect(() => {
		const nowStreaming = streaming();
		if (wasStreaming && !nowStreaming) void refreshRuntimeDetails(true);
		if (wasStreaming !== nowStreaming) void refreshPendingMessages();
		wasStreaming = nowStreaming;
	});

	let wasCompacting = false;
	createEffect(() => {
		const nowCompacting = compacting();
		if (wasCompacting && !nowCompacting) void refreshRuntimeDetails(true);
		wasCompacting = nowCompacting;
	});

	createEffect(() => {
		// Re-fetch pending whenever the fleet-driven count changes; refreshPendingMessages
		// is authoritative (returns empty when there are none) so this never clears
		// on a stale snapshot.
		runtime()?.state.pendingMessageCount;
		void refreshPendingMessages();
	});

	// Persist the composer draft per session so navigating away and back keeps it.
	createEffect(() => {
		if (!archive) setComposerDraft(props.sessionKey, composerText());
	});

	function promptWithAttachmentList(text: string): string {
		const sections: string[] = [];
		if (fileAttachments().length > 0) {
			sections.push(
				[
					"Attached files uploaded to the host (paths only; inspect deliberately if needed):",
					...fileAttachments().map(
						(file) =>
							`- ${file.path} (${file.fileName}, ${formatBytes(file.size)}, ${file.mimeType || "unknown type"})`,
					),
				].join("\n"),
			);
		}
		if (imageAttachments().length > 0) {
			sections.push(
				[
					"Attached images included inline with this turn:",
					...imageAttachments().map(
						(image, index) =>
							`- image ${index + 1}: ${image.fileName} (${formatBytes(image.size)}, ${image.mimeType})`,
					),
				].join("\n"),
			);
		}
		return [text, ...sections].filter((part) => part.trim()).join("\n\n");
	}

	function rejectArguments(name: string, args: string, usage = `/${name}`): boolean {
		if (!args) return false;
		setActionNotice(`Usage: ${usage}`);
		return true;
	}

	function downloadHtmlExport(): void {
		const link = document.createElement("a");
		link.href = api.exportHtmlUrl(props.sessionKey);
		link.download = "";
		document.body.append(link);
		link.click();
		link.remove();
	}

	const builtinHandlers = {
		settings: async (args: string) => {
			if (!rejectArguments("settings", args)) props.store.navigate({ screen: "settings" });
		},
		"scoped-models": async (args: string) => {
			if (rejectArguments("scoped-models", args)) return;
			const cwd = runtime()?.cwd;
			if (!cwd) throw new Error("Cannot open scoped models: the runtime project directory is unavailable");
			props.store.navigate({ screen: "settings", target: "scoped-models", cwd });
		},
		model: async (args: string) => {
			setModelFilter(args);
			setShowModelSelector(true);
		},
		export: async (args: string) => {
			if (!rejectArguments("export", args)) downloadHtmlExport();
		},
		import: async (args: string) => {
			setImportPath(args);
			setImportError(undefined);
			setShowImportModal(true);
		},
		name: async (args: string) => {
			if (args) await api.rename(props.sessionKey, args);
			else setShowRenameModal(true);
		},
		session: async (args: string) => {
			if (!rejectArguments("session", args)) {
				setTopChromeCollapsed(false);
				await openStatsPopover();
			}
		},
		fork: async (args: string) => {
			if (!rejectArguments("fork", args)) await openForkModal();
		},
		tree: async (args: string) => {
			if (!rejectArguments("tree", args)) await openTreeModal();
		},
		new: async (args: string) => {
			if (rejectArguments("new", args)) return;
			if (streaming() || compacting()) {
				setActionNotice("Wait for the current operation to finish before starting a new session.");
				return;
			}
			const result = await api.newSession(props.sessionKey);
			if (disposed || closed()) return;
			if (result.cancelled) setActionNotice("New session cancelled.");
			else {
				await props.store.hydrateSession(props.sessionKey, hydration.signal);
				await props.store.refreshDiskSessions();
			}
		},
		compact: async (args: string) => {
			if (args) {
				await api.compact(props.sessionKey, args);
				setActionNotice("Compaction started.");
			} else {
				setShowCompactModal(true);
			}
		},
		dream: async (args: string) => {
			const result = await api.dream(props.sessionKey, args || undefined);
			setActionNotice(result.message);
		},
		resume: async (args: string) => {
			if (!rejectArguments("resume", args)) await openResumeModal();
		},
		reload: async (args: string) => {
			if (rejectArguments("reload", args)) return;
			if (streaming() || compacting()) {
				setActionNotice("Wait for the current operation to finish before reloading.");
				return;
			}
			await api.reload(props.sessionKey);
			if (disposed || closed()) return;
			const [{ commands: reloadedCommands }] = await Promise.all([
				api.commands(props.sessionKey),
				props.store.hydrateSession(props.sessionKey, hydration.signal),
			]);
			setCommands(reloadedCommands);
			setActionNotice("Reloaded extensions, skills, prompts, themes, and settings.");
		},
		quit: async (args: string) => {
			if (!rejectArguments("quit", args)) await stopRuntime();
		},
	} as const;

	async function send() {
		const text = composerText().trim();
		if (!text && fileAttachments().length === 0 && imageAttachments().length === 0) return;
		setActionError(undefined);
		setActionNotice(undefined);
		const builtin = parseDashboardBuiltin(text, commands());
		if (builtin) {
			if (
				(automationSetup() || session()?.automationRuntime) &&
				["new", "fork", "resume", "import"].includes(builtin.command.name)
			) {
				setActionNotice("Setup chats keep the same transcript. Use New automation to start over.");
				return;
			}
			if (fileAttachments().length > 0 || imageAttachments().length > 0) {
				setActionNotice("Remove attachments before running a built-in command; nothing was sent or discarded.");
				return;
			}
			try {
				await dispatchBuiltinCommand(builtin, builtinHandlers, setActionNotice);
				setComposerText("");
				setHistoryIndex(undefined);
			} catch (err) {
				setActionError(err instanceof Error ? err.message : String(err));
			}
			return;
		}
		const promptText = promptWithAttachmentList(text || "Please review the attached item(s). ");
		try {
			const pendingImages = imageAttachments();
			const images =
				pendingImages.length > 0
					? await Promise.all(
							pendingImages.map(async ({ blob, mimeType }) => ({ data: await blobToBase64(blob), mimeType })),
						)
					: undefined;
			if (disposed || closed()) return;
			if (streaming()) {
				await api.prompt(props.sessionKey, promptText, sendMode(), images);
			} else if (images) {
				await api.prompt(props.sessionKey, promptText, undefined, images);
			} else {
				await api.prompt(props.sessionKey, promptText);
			}
			if (disposed || closed()) return;
			addComposerHistoryEntry(props.sessionKey, promptText);
			setHistoryIndex(undefined);
			setComposerText("");
			clearImageAttachments();
			setFileAttachments([]);
			void refreshPendingMessages();
		} catch (err) {
			setActionError(err instanceof Error ? err.message : String(err));
		}
	}

	async function abort() {
		setStopping(true);
		try {
			await api.abort(props.sessionKey);
			if (disposed || closed()) return;
			// TUI ESC parity: clear the queue and return queued messages to the
			// composer so they don't silently restart the agent after the abort.
			await restorePendingToComposer();
		} catch (err) {
			setActionError(err instanceof Error ? err.message : String(err));
		} finally {
			setStopping(false);
		}
	}

	async function stopRuntime() {
		if (stoppingRuntime()) return;
		setStoppingRuntime(true);
		setActionError(undefined);
		try {
			await props.store.stopRuntime(props.sessionKey);
		} catch (err) {
			setActionError(err instanceof Error ? err.message : String(err));
		} finally {
			setStoppingRuntime(false);
		}
	}

	async function abortStatus(key: string) {
		try {
			if (key === "compaction") await api.abortCompaction(props.sessionKey);
			else if (key === "retry") await api.abortRetry(props.sessionKey);
		} catch (err) {
			setActionError(err instanceof Error ? err.message : String(err));
		}
	}

	function setAllToolDetails(open: boolean) {
		chatRef?.querySelectorAll<HTMLDetailsElement>("details.tool").forEach((detail) => {
			detail.open = open;
		});
	}

	const liveAgents = () =>
		closed() ? [] : Object.values(session()?.backgroundAgents ?? {}).filter((agent) => agent.status === "running");
	const doneAgents = () =>
		Object.values(session()?.backgroundAgents ?? {}).filter((agent) => closed() || agent.status !== "running");
	// Newest spawned subagent first, oldest last. Array.prototype.sort is stable,
	// so equal timestamps keep spawn (insertion) order.
	const sortedAgents = () =>
		Object.values(session()?.backgroundAgents ?? {}).sort(
			(a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt),
		);
	const tasks = () => session()?.tasks ?? [];
	const tasksDone = () => tasks().filter((t) => t.status === "completed").length;
	const ctx = () => stats()?.contextUsage ?? runtime()?.state.contextUsage;
	const isMobile = sidebar.mobile;
	// Fleet sidebar hidden state in either mode: desktop uses the persisted
	// collapse preference, mobile uses the transient overlay signal.
	const sidebarHidden = () => (isMobile() ? !sidebar.open() : sidebar.collapsed());
	const displaySessionName = () => session()?.sessionName ?? runtime()?.state.sessionName;
	const headerTitle = () => {
		const name = archive?.title ?? displaySessionName() ?? session()?.title;
		const role = automationRoleLabel(automationRole());
		return role ? (name ? `${role} · ${name}` : role) : (name ?? props.sessionKey);
	};
	const backToAutomate = () => !!archive || automationSetup() || !!automationRole();
	const sessionCwd = () => runtime()?.cwd ?? closed()?.cwd;
	const historicalSession = () => {
		const sessionFile = runtime()?.state.sessionFile ?? closed()?.sessionFile;
		return sessionFile
			? props.store.fleet().diskSessions.find((candidate) => candidate.path === sessionFile)
			: undefined;
	};
	const historicalCwd = () => historicalSession()?.cwd ?? closed()?.historicalCwd;
	const differingHistoricalCwd = () => {
		const effective = sessionCwd();
		const historical = historicalCwd();
		if (!effective || !historical) return undefined;
		return historical === effective ? undefined : historical;
	};
	const cwdWithBranch = () => {
		const cwd = sessionCwd();
		if (!cwd) return undefined;
		const currentBranch = branch();
		return `${shortenPath(cwd)}${currentBranch ? ` (${currentBranch})` : ""}`;
	};
	const tokenSummary = () => {
		const tokens = stats()?.tokens;
		if (!tokens) return undefined;
		const parts: string[] = [];
		if (tokens.input) parts.push(`↑${formatTokens(tokens.input)}`);
		if (tokens.output) parts.push(`↓${formatTokens(tokens.output)}`);
		if (tokens.cacheRead) parts.push(`R${formatTokens(tokens.cacheRead)}`);
		if (tokens.cacheWrite) parts.push(`W${formatTokens(tokens.cacheWrite)}`);
		return parts.length > 0 ? parts.join(" ") : undefined;
	};
	const costSummary = () => {
		const sessionCost = stats()?.cost ?? 0;
		const subagentCost = stats()?.subagentCost ?? 0;
		const usingSubscription = runtime()?.state.usingSubscription ?? false;
		if (!sessionCost && !subagentCost && !usingSubscription) return undefined;
		let text = `$${sessionCost.toFixed(3)}${usingSubscription ? " (sub)" : ""}`;
		if (subagentCost > 0) text += ` + $${subagentCost.toFixed(3)} subs`;
		const sessionTotal = sessionCost + subagentCost;
		const todayBreakdown = dailyCost();
		if (todayBreakdown !== undefined && todayBreakdown.cost > sessionTotal)
			text += `, today: $${todayBreakdown.cost.toFixed(2)}`;
		return text;
	};
	const contextSummary = () => {
		const usage = ctx();
		if (!usage) return undefined;
		const percent = usage.percent === null ? "?" : `${usage.percent.toFixed(0)}%`;
		return `ctx ${percent}/${formatTokens(usage.contextWindow)}`;
	};
	const tokPerSecond = () => performanceIndicatorForModel(performance(), runtime()?.state.model);
	const infoStats = () =>
		[tokenSummary(), costSummary(), contextSummary(), tokPerSecond()].filter(Boolean) as string[];
	const pendingMessageItems = () => [
		...(
			pendingMessages().steeringMessages ?? pendingMessages().steering.map((text): QueuedMessageDto => ({ text }))
		).map((message) => ({
			kind: "steer",
			text: message.images?.length ? `${message.text} (${message.images.length} image(s))` : message.text,
		})),
		...(
			pendingMessages().followUpMessages ?? pendingMessages().followUp.map((text): QueuedMessageDto => ({ text }))
		).map((message) => ({
			kind: "follow-up",
			text: message.images?.length ? `${message.text} (${message.images.length} image(s))` : message.text,
		})),
	];
	const commandQuery = () => {
		const text = composerText();
		if (commandMenuClosed() || !text.startsWith("/")) return undefined;
		const query = text.slice(1);
		if (/\s/.test(query)) return undefined;
		return query.toLowerCase();
	};
	const commandMatchesForComposer = createMemo(() => {
		const query = commandQuery();
		return query === undefined ? [] : commandMatches(commands(), query);
	});
	const showCommandMenu = () => commandMatchesForComposer().length > 0;
	const acceptCommand = (command: CommandDto) => {
		setComposerText(`/${command.name} `);
		setCommandMenuClosed(true);
		queueMicrotask(() => composerRef?.focus());
	};
	createEffect(() => {
		const length = commandMatchesForComposer().length;
		if (commandSelection() >= length) setCommandSelection(Math.max(0, length - 1));
	});

	const banners = createMemo<BannerItem[]>(() => {
		if (archive) return archive.error ? [archive.error] : [];
		const items: BannerItem[] = [];
		const closedState = closed();
		if (closedState && !closedState.bannerDismissed) {
			const resumeErrorText = closedState.resumeError ? `\nResume failed: ${closedState.resumeError}` : "";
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
			actions.push({
				label: backToAutomate() ? "Return to Automate" : "Return to fleet",
				run: () => props.store.navigate({ screen: backToAutomate() ? "automate" : "fleet" }),
				disabled: closedState.resuming,
			});
			items.push({
				key: "closed",
				text: `session ${props.sessionKey} was closed${resumeErrorText}`,
				tone: closedState.resumeError ? "error" : "warning",
				onDismiss: () => props.store.dismissClosedBanner(props.sessionKey),
				actions,
			});
		}
		const fallbackMessage = runtime()?.state.modelFallbackMessage;
		if (fallbackMessage && !fallbackDismissed()) {
			items.push({
				key: "fallback",
				text: fallbackMessage,
				tone: "warning",
				onDismiss: () => setFallbackDismissed(true),
			});
		}
		for (const status of session()?.statusEntries ?? []) {
			if (status.dismissed) continue;
			items.push({
				key: `status:${status.id}`,
				text: status.text,
				tone: status.tone,
				onDismiss: () => props.store.dismissStatusBanner(props.sessionKey, status.id),
			});
		}
		for (const toast of session()?.toasts ?? []) {
			items.push({
				key: `toast:${toast.id}`,
				text: toast.text,
				tone: toast.tone,
				onDismiss: () => props.store.dismissToast(toast.id),
			});
		}
		if (actionError()) {
			items.push({
				key: "action-error",
				text: actionError()!,
				tone: "error",
				onDismiss: () => setActionError(undefined),
			});
		}
		if (actionNotice()) {
			items.push({
				key: "action-notice",
				text: actionNotice()!,
				tone: "info",
				onDismiss: () => setActionNotice(undefined),
			});
		}
		return items;
	});

	return (
		<div class="session-screen">
			<header class="session-bar" classList={{ collapsed: topChromeCollapsed() }}>
				<div class="session-bar-inner session-bar-main">
					<div class="session-navigation">
						<a class="back" href={backToAutomate() ? "#/automate" : "#/"}>
							{archive ? "← Automate" : backToAutomate() ? "← automate" : "← fleet"}
						</a>
					</div>
					<span class="title">{headerTitle()}</span>
					<div class="session-header-actions">
						<ConnectionIndicator store={props.store} class="session-connection-indicator" />

						<Show when={!archive}>
							<button
								type="button"
								class="chrome-toggle"
								title={topChromeCollapsed() ? "show session details" : "hide session details"}
								onClick={() => setTopChromeCollapsed(!topChromeCollapsed())}
							>
								{topChromeCollapsed() ? "details ▾" : "details ▴"}
							</button>
						</Show>
					</div>
				</div>
				<Show when={!archive && !topChromeCollapsed() && !closed()}>
					<div class="session-bar-inner session-controls">
						<button
							type="button"
							class="switcher optional model-switcher"
							title={modelTitle(runtime()?.state.model)}
							disabled={readOnly()}
							onClick={() => setShowModelSelector(true)}
						>
							<span class="label">model</span> <span class="value">{modelLabel(runtime()?.state.model)}</span>
						</button>
						<button
							type="button"
							class="switcher optional"
							disabled={readOnly()}
							onClick={async () => {
								const current = runtime()?.state.thinkingLevel ?? "off";
								const levels = availableThinkingLevels();
								const next = levels[(levels.indexOf(current) + 1) % levels.length];
								try {
									const result = await api.setThinking(props.sessionKey, next);
									props.store.setRuntimeThinkingLevel(props.sessionKey, next, result.settingsRevision);
								} catch (err) {
									setActionError(err instanceof Error ? err.message : String(err));
								}
							}}
						>
							<span class="label">think</span> {runtime()?.state.thinkingLevel ?? "—"}
						</button>
						<Show when={ctx()}>
							<output class="switcher">
								<span class="label">ctx</span>{" "}
								{ctx()!.percent === null ? "?" : `${ctx()!.percent!.toFixed(0)}%`}
							</output>
						</Show>
						<button type="button" class="switcher" onClick={() => setShowOverflow(!showOverflow())}>
							⋯
						</button>
					</div>
				</Show>

				<Show when={!archive && !topChromeCollapsed()}>
					<Show when={showOverflow()}>
						<div class="session-bar-inner" style={{ "justify-content": "flex-end", gap: "8px" }}>
							<a class="btn btn-small" href={api.exportHtmlUrl(props.sessionKey)}>
								export HTML
							</a>
							<Show when={!readOnly()}>
								<button type="button" class="btn btn-small" onClick={() => setShowCompactModal(true)}>
									compact now
								</button>
							</Show>
							<button type="button" class="btn btn-small" onClick={() => setAllToolDetails(true)}>
								expand tools
							</button>
							<button type="button" class="btn btn-small" onClick={() => setAllToolDetails(false)}>
								collapse tools
							</button>
							<Show when={!readOnly()}>
								<button type="button" class="btn btn-small" onClick={() => setShowRenameModal(true)}>
									rename
								</button>
								<button type="button" class="btn btn-small" onClick={openForkModal}>
									fork
								</button>
							</Show>
							<button type="button" class="btn btn-small" onClick={openContextModal}>
								loaded context
							</button>
							<Show when={isMobile() && !readOnly()}>
								<button type="button" class="btn btn-small" onClick={() => setShowModelSelector(true)}>
									model: {modelLabel(runtime()?.state.model)}
								</button>
								<button
									type="button"
									class="btn btn-small"
									onClick={async () => {
										const current = runtime()?.state.thinkingLevel ?? "off";
										const levels = availableThinkingLevels();
										const next = levels[(levels.indexOf(current) + 1) % levels.length];
										try {
											const result = await api.setThinking(props.sessionKey, next);
											props.store.setRuntimeThinkingLevel(props.sessionKey, next, result.settingsRevision);
										} catch (err) {
											setActionError(err instanceof Error ? err.message : String(err));
										}
									}}
								>
									think: {runtime()?.state.thinkingLevel ?? "—"}
								</button>
							</Show>
							<Show when={!readOnly()}>
								<button
									type="button"
									class="btn btn-small btn-danger"
									disabled={stoppingRuntime()}
									onClick={stopRuntime}
								>
									{stoppingRuntime() ? "stopping runtime…" : "stop runtime"}
								</button>
							</Show>
						</div>
					</Show>
				</Show>
				<Show when={!archive && (!topChromeCollapsed() || hasSidebar())}>
					<div class="session-bar-inner session-info-bar">
						<Show when={!topChromeCollapsed()}>
							<span class="session-info-left">
								<Show when={cwdWithBranch()} fallback={displaySessionName() ?? "session"}>
									{(cwd) => (
										<>
											<span class="project">{cwd()}</span>
											<Show when={displaySessionName()}>{(name) => <span> • {name()}</span>}</Show>
										</>
									)}
								</Show>
							</span>
							<Show when={differingHistoricalCwd()}>
								<span class="historical-cwd" title={differingHistoricalCwd()}>
									original session: {shortenPath(differingHistoricalCwd()!)}
								</span>
							</Show>
						</Show>
						<div class="session-summary-row">
							<Show when={hasSidebar()}>
								<FleetSidebarToggle
									store={props.store}
									runtimes={sidebarEntries()}
									id={sidebar.id}
									hidden={sidebarHidden()}
									onToggle={sidebar.toggle}
								/>
							</Show>
							<Show when={!topChromeCollapsed()}>
								<button
									type="button"
									class="session-info-right stats-trigger"
									disabled={!!closed()}
									onClick={openStatsPopover}
								>
									<For each={infoStats()}>{(item) => <span>{item}</span>}</For>
								</button>
							</Show>
						</div>
						<Show when={!topChromeCollapsed() && showStatsPopover()}>
							<div class="stats-popover" ref={statsPopoverRef}>
								<Show when={statsPopoverError()}>
									<p class="pair-error">{statsPopoverError()}</p>
								</Show>
								<Show when={stats()} fallback={<p class="muted small">loading stats…</p>}>
									{(s) => (
										<div class="stats-grid">
											<span>user messages</span>
											<strong>{s().userMessages}</strong>
											<span>assistant messages</span>
											<strong>{s().assistantMessages}</strong>
											<span>tool calls/results</span>
											<strong>
												{s().toolCalls}/{s().toolResults}
											</strong>
											<span>input/output</span>
											<strong>
												{formatTokens(s().tokens.input)} / {formatTokens(s().tokens.output)}
											</strong>
											<span>cache read/write</span>
											<strong>
												{formatTokens(s().tokens.cacheRead)} / {formatTokens(s().tokens.cacheWrite)}
											</strong>
											<span>total tokens</span>
											<strong>{formatTokens(s().tokens.total)}</strong>
											<span>cost</span>
											<strong>${s().cost.toFixed(4)}</strong>
										</div>
									)}
								</Show>
							</div>
						</Show>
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
							<Show
								when={archive ? !archive.loading && archive.entries.length > 0 : session()}
								fallback={
									(!archive?.error || archive.loading) && (
										<p class="muted">
											{archive && !archive.loading ? "No saved messages." : "loading transcript…"}
										</p>
									)
								}
							>
								<For each={session()?.widgets.above}>{(line) => <div class="widget-block">{line}</div>}</For>
								<Transcript
									entries={archive?.entries ?? session()!.entries}
									resetKey={props.sessionKey}
									imageScope={archive?.imageScope ?? { runtimeKey: props.sessionKey }}
								/>
								<Show when={session()?.uiRequests.find((r) => r.method === "ask")}>
									{(request) => (
										<AskWizard
											request={request()}
											onRespond={respondToUiRequest}
											onStop={() => void abort()}
											stopping={stopping()}
										/>
									)}
								</Show>
								<For each={session()?.widgets.below}>{(line) => <div class="widget-block">{line}</div>}</For>
							</Show>
						</div>
					</main>

					<footer class="dock" classList={{ collapsed: bottomDockCollapsed() }}>
						<div class="dock-collapse-row">
							<button
								type="button"
								class="chrome-toggle"
								title={
									readOnly()
										? "read-only session transcript"
										: closed()
											? "closed session transcript"
											: bottomDockCollapsed()
												? "show composer and controls"
												: "hide composer and controls"
								}
								disabled={readOnly() || !!closed()}
								onClick={() => setBottomDockCollapsed(!bottomDockCollapsed())}
							>
								{readOnly()
									? "read-only"
									: closed()
										? "closed"
										: bottomDockCollapsed()
											? "compose ▴"
											: "compose ▾"}
							</button>
							<Show when={bottomDockCollapsed()}>
								<span class="dock-collapsed-hint">
									{showStopControls()
										? "agent working — open controls to stop or steer"
										: pendingMessageItems().length > 0
											? `${pendingMessageItems().length} queued message(s)`
											: "composer hidden for transcript reading"}
								</span>
							</Show>
						</div>
						<Show when={!bottomDockCollapsed()}>
							<div class="dock-inner">
								<Show
									when={
										tasks().length > 0 ||
										liveAgents().length + doneAgents().length > 0 ||
										showStopControls() ||
										abortableStatuses().length > 0
									}
								>
									<div class="dock-panels">
										<Show when={tasks().length > 0}>
											<details class="tasks" open={!isMobile()}>
												<summary>
													tasks — {tasksDone()} of {tasks().length} done
												</summary>
												<ul>
													<For each={tasks()}>
														{(task) => (
															<li
																classList={{
																	done: task.status === "completed",
																	active: task.status === "in_progress",
																}}
															>
																{task.status === "completed"
																	? "☑"
																	: task.status === "in_progress"
																		? "⧖"
																		: "☐"}{" "}
																{task.title}
															</li>
														)}
													</For>
												</ul>
											</details>
										</Show>

										<Show when={liveAgents().length + doneAgents().length > 0}>
											<details class="tasks subagents" open={!isMobile()}>
												<summary>
													subagents — {liveAgents().length} running · {doneAgents().length} done
												</summary>
												<ul class="subagent-list">
													<For each={sortedAgents()}>
														{(agent) => (
															<li>
																<button
																	type="button"
																	class="agent-chip"
																	title="view this subagent's session"
																	onClick={() =>
																		props.store.navigate({
																			screen: "subagent",
																			key: props.sessionKey,
																			agentId: agent.agentId,
																		})
																	}
																>
																	<span
																		class={agent.status === "running" && !closed() ? "live" : "done"}
																	>
																		{agent.status === "running"
																			? closed()
																				? "○"
																				: "●"
																			: agent.status === "completed"
																				? "✓"
																				: agent.status === "cancelled"
																					? "■"
																					: "✕"}
																	</span>
																	<span class="task">
																		{agent.agentType} — {agent.taskSummary}
																		<Show when={agent.arbitrations?.at(-1)}>
																			{(record) =>
																				record().status === "failure"
																					? " · arbitration failed"
																					: ` · ${record().final?.model ?? record().proposed.model} @ ${record().final?.thinking ?? record().proposed.thinking}`
																			}
																		</Show>
																	</span>
																</button>
															</li>
														)}
													</For>
												</ul>
											</details>
										</Show>

										<Show
											when={
												streaming() ||
												(!readOnly() && (showStopControls() || abortableStatuses().length > 0))
											}
										>
											<div class="status-line">
												<Show when={streaming()}>
													<span class="working">
														● working{session()?.workingText ? ` — ${session()!.workingText}` : ""}
														{elapsed() > 2 ? ` (${elapsed()}s)` : ""}
													</span>
												</Show>
												<For each={readOnly() ? [] : abortableStatuses()}>
													{(status) => (
														<button
															type="button"
															class="btn btn-small btn-danger inline-stop"
															onClick={() => abortStatus(status.key)}
														>
															stop {status.key}
														</button>
													)}
												</For>
												<Show when={showStopControls() && !readOnly()}>
													<button
														type="button"
														class="btn btn-small btn-danger"
														disabled={stopping()}
														onClick={abort}
													>
														{stopping() ? "stopping…" : "■ stop"}
													</button>
												</Show>
											</div>
										</Show>
									</div>
								</Show>

								<Show
									when={!readOnly() && !closed()}
									fallback={
										<div class="readonly-note">
											{archive
												? "This transcript is read-only."
												: automationRole()
													? "The automation runs this session. It is read-only; stop the run from Automate."
													: "This session is closed; its transcript is read-only."}
										</div>
									}
								>
									<div class="composer">
										<Show when={pendingMessageItems().length > 0}>
											<div class="queued-message-row">
												<For each={pendingMessageItems()}>
													{(item) => (
														<span class="queued-chip" title={item.text}>
															<span class="queued-kind">{item.kind}</span>
															{item.text}
														</span>
													)}
												</For>
												<button type="button" class="btn btn-small" onClick={restorePendingToComposer}>
													restore to composer
												</button>
											</div>
										</Show>
										<Show when={fileAttachments().length > 0 || imageAttachments().length > 0}>
											<div class="attachment-strip">
												<For each={fileAttachments()}>
													{(file, index) => (
														<span class="attachment-file" title={file.path}>
															<span>📎 {file.fileName}</span>
															<span class="muted">{formatBytes(file.size)}</span>
															<button
																type="button"
																aria-label="remove file attachment"
																onClick={() =>
																	setFileAttachments((current) =>
																		current.filter((_, i) => i !== index()),
																	)
																}
															>
																×
															</button>
														</span>
													)}
												</For>
												<For each={imageAttachments()}>
													{(image, index) => (
														<span
															class="attachment-thumb"
															title={`${image.fileName} (${formatBytes(image.size)})`}
														>
															<img src={image.previewUrl} alt={image.fileName} />
															<button
																type="button"
																aria-label="remove image"
																onClick={() => removeImageAttachment(index())}
															>
																×
															</button>
														</span>
													)}
												</For>
											</div>
										</Show>
										<Show when={showCommandMenu()}>
											<div
												class="command-popover"
												role="listbox"
												id="command-listbox"
												aria-label="slash commands"
											>
												<For each={commandMatchesForComposer()}>
													{(command, index) => (
														<button
															type="button"
															id={`command-option-${index()}`}
															role="option"
															aria-selected={commandSelection() === index()}
															class="command-option"
															classList={{ selected: commandSelection() === index() }}
															onMouseEnter={() => setCommandSelection(index())}
															onClick={() => acceptCommand(command)}
														>
															<span class="command-name">/{command.name}</span>
															<Show when={command.description}>
																<span class="command-description">{command.description}</span>
															</Show>
															<span class="command-source">{command.source}</span>
														</button>
													)}
												</For>
											</div>
										</Show>
										<textarea
											ref={composerRef}
											placeholder={
												streaming() ? "Message dreb — sends as steer while it works…" : "Message dreb…"
											}
											value={composerText()}
											aria-controls={showCommandMenu() ? "command-listbox" : undefined}
											aria-activedescendant={
												showCommandMenu() ? `command-option-${commandSelection()}` : undefined
											}
											onPaste={(e) => {
												const files = [...(e.clipboardData?.items ?? [])]
													.filter((item) => item.type.startsWith("image/"))
													.map((item) => item.getAsFile())
													.filter((file): file is File => !!file);
												if (files.length > 0) {
													e.preventDefault();
													void addImageFiles(files);
												}
											}}
											onInput={(e) => {
												setCommandMenuClosed(false);
												setCommandSelection(0);
												setHistoryIndex(undefined);
												setComposerText(e.currentTarget.value);
												autoGrowTextarea(e.currentTarget);
											}}
											onKeyDown={(e) => {
												if (showCommandMenu()) {
													if (e.key === "ArrowDown") {
														e.preventDefault();
														setCommandSelection(
															(commandSelection() + 1) % commandMatchesForComposer().length,
														);
														return;
													}
													if (e.key === "ArrowUp") {
														e.preventDefault();
														setCommandSelection(
															(commandSelection() - 1 + commandMatchesForComposer().length) %
																commandMatchesForComposer().length,
														);
														return;
													}
													if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !isMobile())) {
														e.preventDefault();
														const command = commandMatchesForComposer()[commandSelection()];
														if (command && e.key === "Enter" && composerText() === `/${command.name}`) {
															setCommandMenuClosed(true);
															void send();
														} else if (command) {
															acceptCommand(command);
														}
														return;
													}
													if (e.key === "Escape") {
														e.preventDefault();
														setCommandMenuClosed(true);
														return;
													}
												}
												if (
													(e.key === "ArrowUp" || e.key === "ArrowDown") &&
													(composerText() === "" || historyIndex() !== undefined)
												) {
													const history = getComposerHistory(props.sessionKey);
													if (history.length > 0) {
														e.preventDefault();
														if (e.key === "ArrowUp") {
															const next =
																historyIndex() === undefined
																	? history.length - 1
																	: Math.max(0, historyIndex()! - 1);
															setHistoryIndex(next);
															setComposerText(history[next] ?? "");
														} else if (historyIndex() !== undefined) {
															const next = historyIndex()! + 1;
															if (next >= history.length) {
																setHistoryIndex(undefined);
																setComposerText("");
															} else {
																setHistoryIndex(next);
																setComposerText(history[next] ?? "");
															}
														}
													}
													return;
												}
												if (e.key === "Enter" && !e.shiftKey && !isMobile()) {
													e.preventDefault();
													send();
												}
											}}
										/>
										<div class="composer-row">
											<input
												ref={genericFileInputRef}
												type="file"
												multiple
												class="hidden-file-input"
												onChange={(e) => {
													void addGenericFiles(e.currentTarget.files ?? []);
													e.currentTarget.value = "";
												}}
											/>
											<input
												ref={imageFileInputRef}
												type="file"
												accept="image/*"
												multiple
												class="hidden-file-input"
												onChange={(e) => {
													void addImageFiles(e.currentTarget.files ?? []);
													e.currentTarget.value = "";
												}}
											/>
											<button
												type="button"
												class="btn btn-small"
												title="attach file (uploads to workspace and sends path)"
												onClick={() => genericFileInputRef?.click()}
											>
												📎 file
											</button>
											<button
												type="button"
												class="btn btn-small"
												title="attach image inline"
												onClick={() => imageFileInputRef?.click()}
											>
												🖼 photo
											</button>
											<Show when={streaming()}>
												<span class="mode-toggle" role="radiogroup" aria-label="send mode">
													<button
														type="button"
														classList={{ selected: sendMode() === "steer" }}
														title="Deliver now — injected into the running turn"
														onClick={() => setSendMode("steer")}
													>
														steer
													</button>
													<button
														type="button"
														classList={{ selected: sendMode() === "follow_up" }}
														title="Queue — delivered after the agent finishes"
														onClick={() => setSendMode("follow_up")}
													>
														follow-up
													</button>
												</span>
											</Show>
											<Show when={session()?.suggestedCommand}>
												<button
													type="button"
													class="ghost-suggest"
													onClick={() => setComposerText(session()!.suggestedCommand!)}
												>
													suggested: <code>{session()!.suggestedCommand}</code>{" "}
													<span class="key">tap</span>
												</button>
											</Show>
											<button type="button" class="btn btn-primary btn-small send" onClick={send}>
												send ↵
											</button>
										</div>
									</div>
								</Show>
							</div>
						</Show>
					</footer>
				</div>
			</div>

			<Show when={session()?.uiRequests.find((r) => r.method !== "ask")} keyed>
				{(request) => (
					// ask_user renders inline in the transcript (see .chat-inner) as a
					// multi-question wizard; only the other extension UI methods use a
					// blocking modal overlay (still one at a time).
					<ExtensionUiModal request={request} onRespond={respondToUiRequest} />
				)}
			</Show>

			<Show when={showModelSelector()}>
				<ModelSelectorModal
					sessionKey={props.sessionKey}
					state={runtime()?.state}
					initialFilter={modelFilter()}
					onClose={() => {
						setShowModelSelector(false);
						setModelFilter("");
					}}
					onSelected={(result) => props.store.setRuntimeModel(props.sessionKey, result)}
				/>
			</Show>

			<Show when={showCompactModal()}>
				<Modal
					title="compact context"
					onDismiss={() => setShowCompactModal(false)}
					actions={
						<>
							<button type="button" class="btn btn-small" onClick={() => setShowCompactModal(false)}>
								cancel
							</button>
							<button
								type="button"
								class="btn btn-small btn-primary"
								onClick={async () => {
									setShowCompactModal(false);
									try {
										await api.compact(props.sessionKey);
									} catch (err) {
										setActionError(err instanceof Error ? err.message : String(err));
									}
								}}
							>
								compact
							</button>
						</>
					}
				>
					<p>Summarize older context to free window space. The transcript keeps a summary card.</p>
				</Modal>
			</Show>

			<Show when={showContextModal()}>
				<LoadedContextModal
					resources={resources()}
					error={resourcesError()}
					onClose={() => setShowContextModal(false)}
				/>
			</Show>

			<Show when={showForkModal()}>
				<Modal title="fork from message" onDismiss={() => setShowForkModal(false)}>
					<Show when={forkError()}>
						<p class="pair-error">{forkError()}</p>
					</Show>
					<Show when={forkMessages().length > 0} fallback={<p class="muted small">loading forkable messages…</p>}>
						<div class="fork-message-list">
							<For each={forkMessages()}>
								{(message) => (
									<button
										type="button"
										class="fork-message"
										onClick={() => selectForkMessage(message.entryId)}
									>
										<span class="fork-role">{message.role === "assistant" ? "assistant" : "you"}</span>
										<span>{message.text}</span>
									</button>
								)}
							</For>
						</div>
					</Show>
				</Modal>
			</Show>

			<Show when={showTreeModal()}>
				<TreeModal
					roots={treeRoots()}
					leafId={treeLeafId()}
					loading={treeLoading()}
					error={treeError()}
					onClose={() => setShowTreeModal(false)}
					onNavigate={navigateTree}
				/>
			</Show>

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

			<Show when={showResumeModal()}>
				<ResumeModal
					sessions={resumeSessions()}
					loading={resumeLoading()}
					error={resumeError()}
					onClose={() => setShowResumeModal(false)}
					onResume={resumeSession}
				/>
			</Show>

			<Show when={showImportModal()}>
				<ImportModal
					initialPath={importPath()}
					error={importError()}
					onClose={() => setShowImportModal(false)}
					onImport={importSession}
				/>
			</Show>

			<Show when={showRenameModal()}>
				<RenameModal
					current={displaySessionName() ?? ""}
					onClose={() => setShowRenameModal(false)}
					onRename={async (name) => {
						try {
							await api.rename(props.sessionKey, name);
							setShowRenameModal(false);
						} catch (err) {
							setActionError(err instanceof Error ? err.message : String(err));
						}
					}}
				/>
			</Show>
		</div>
	);
}

function RenameModal(props: { current: string; onClose: () => void; onRename: (name: string) => void }): JSX.Element {
	const [name, setName] = createSignal(props.current);
	return (
		<Modal
			title="rename session"
			onDismiss={props.onClose}
			actions={
				<>
					<button type="button" class="btn btn-small" onClick={props.onClose}>
						cancel
					</button>
					<button
						type="button"
						class="btn btn-small btn-primary"
						disabled={!name().trim()}
						onClick={() => props.onRename(name().trim())}
					>
						rename
					</button>
				</>
			}
		>
			<div class="field">
				<input type="text" value={name()} onInput={(e) => setName(e.currentTarget.value)} />
			</div>
		</Modal>
	);
}
