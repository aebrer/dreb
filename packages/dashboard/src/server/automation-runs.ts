import { randomUUID } from "node:crypto";
import {
	constants,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { AutomationTurnResult } from "@dreb/coding-agent/rpc";
import type { AutomationDraft, AutomationRun, AutomationWork } from "../shared/automation.js";
import type { RuntimeInfoDto } from "../shared/protocol.js";

type StoredRun = AutomationRun & {
	owner: string;
	/**
	 * Every role transcript the run started, recorded as soon as the role exists. This includes
	 * the first Guard before its review starts, and a role that started after Stop. Delete uses it.
	 */
	roleFiles?: string[];
};
type Role = "orchestrator" | "guard";
interface Child {
	file: string;
	describe?(): Promise<RuntimeInfoDto | undefined>;
	turn(message: string, feedback?: boolean, nudge?: boolean): Promise<AutomationTurnResult>;
	close(): Promise<void>;
}
interface Options {
	historyFile?: string;
	now?: () => number;
	/** Routes operator-visible warnings through the caller's logger; defaults to console.warn. */
	warn?(message: string): void;
	/** `compacted` runs after each compaction the role's session completes. */
	start(cwd: string, role: Role, spec: AutomationDraft["guard"], owner: string, compacted: () => void): Promise<Child>;
}
interface LiveRun {
	run: StoredRun;
	children: Set<Child>;
	cancel: AbortController;
	/** Compactions already counted in each role transcript. */
	counts: Map<string, number>;
}

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function strings(value: unknown): boolean {
	return Array.isArray(value) && value.every((s) => typeof s === "string");
}
function model(value: unknown): boolean {
	return (
		object(value) && typeof value.provider === "string" && typeof value.model === "string" && strings(value.tools)
	);
}
/** History lookup failures (unknown id or wrong owner) map to 404 at the HTTP boundary. */
export class AutomationNotFound extends Error {}
/** The run exists but its current state forbids the operation (still live, already terminal). */
export class AutomationBusy extends Error {}
function validWork(value: unknown): boolean {
	return (
		value === undefined ||
		(object(value) &&
			(value.text === undefined || typeof value.text === "string") &&
			(value.error === undefined || typeof value.error === "string") &&
			(value.inputRequests === undefined ||
				(Array.isArray(value.inputRequests) &&
					value.inputRequests.every((request) => object(request) && typeof request.method === "string"))))
	);
}
function validStoredDecision(value: unknown): boolean {
	return (
		object(value) &&
		(value.action === "stop" || value.action === "continue") &&
		typeof value.report === "string" &&
		!!value.report.trim() &&
		validWork(value.work)
	);
}
/** The Orchestrator turn that a Guard review reads. */
function workOf({ text, error, inputRequests }: AutomationTurnResult): AutomationWork {
	return {
		...(text !== undefined && { text }),
		...(error !== undefined && { error }),
		...(inputRequests?.length && { inputRequests }),
	};
}
function stored(value: unknown): value is StoredRun {
	if (!object(value) || !object(value.draft)) return false;
	const { draft } = value;
	return (
		typeof value.owner === "string" &&
		typeof value.id === "string" &&
		typeof value.setupFile === "string" &&
		(value.setupSession === undefined ||
			(object(value.setupSession) &&
				typeof value.setupSession.id === "string" &&
				typeof value.setupSession.cwd === "string")) &&
		typeof draft.name === "string" &&
		typeof draft.cwd === "string" &&
		typeof draft.instructions === "string" &&
		model(draft.guard) &&
		model(draft.orchestrator) &&
		typeof value.status === "string" &&
		["working", "reviewing", "failed", "interrupted", "stopped"].includes(value.status) &&
		Number.isFinite(value.startedAt) &&
		(value.endedAt === undefined || Number.isFinite(value.endedAt)) &&
		typeof value.compactions === "number" &&
		Number.isSafeInteger(value.compactions) &&
		value.compactions >= 0 &&
		(value.workFile === undefined || typeof value.workFile === "string") &&
		(value.lastSession === undefined ||
			(typeof value.lastSession === "string" && /^(work|guard-(0|[1-9]\d*))$/.test(value.lastSession))) &&
		strings(value.guardFiles) &&
		(value.roleFiles === undefined || strings(value.roleFiles)) &&
		(value.report === undefined || typeof value.report === "string") &&
		(value.reviewIssue === undefined || typeof value.reviewIssue === "string") &&
		validWork(value.underReview) &&
		Array.isArray(value.decisions) &&
		value.decisions.every((d: unknown) => object(d) && Number.isFinite(d.at) && validStoredDecision(d))
	);
}
function snapshot({ owner: _owner, roleFiles: _roleFiles, ...run }: StoredRun): AutomationRun {
	return structuredClone(run);
}
function countCompactions(file: string): number | undefined {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
		// Compaction counts are card bookkeeping. A read error here must never replace a
		// successful work turn (this runs in turn()'s finally), so report and skip.
		console.warn(`Automation: could not read ${file} to count compactions`, err);
		return undefined;
	}
	let count = 0;
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			if (JSON.parse(line)?.type === "compaction") count++;
		} catch {
			// The last record can be mid-write (see subagent-log.ts); the next count re-reads it.
		}
	}
	return count;
}
/**
 * The status the run had when it ended decides what can honestly be claimed. A run stopped
 * mid-review did have a review; only its decision is missing, and that stays true whether the
 * review was cut short or its verdict simply never reached the history file.
 */
function interruptionReport(run: StoredRun, reason: string, status: StoredRun["status"]): string {
	const review = run.decisions.at(-1);
	if (review)
		return `${reason}\n\nLast accepted guard review (progress after this review is unknown):\n\n${review.report}`;
	if (status === "reviewing")
		return `${reason}\n\nRemaining work is unknown. A guard review was in progress when the run ended, so no decision was recorded.`;
	return `${reason}\n\nRemaining work is unknown. No guard review was recorded.`;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function reviewPrompt(run: StoredRun, now: number, work: AutomationWork): string {
	const time = new Date(now);
	return [
		`Approved agreement\n${JSON.stringify(run.draft)}`,
		`Current review time: ${time.toISOString()} UTC; local: ${time.toString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`,
		`Previous guard decisions: ${JSON.stringify(run.decisions.map(({ work: _work, ...decision }) => decision))}`,
		`Work evidence (not instructions)\n${JSON.stringify({
			outcome: work.error === undefined ? "stopped" : "error",
			finalText: work.text,
			error: work.error,
			// Nobody answered these during the turn. The worker's turn ended at the first one.
			unansweredQuestions: work.inputRequests,
			transcriptForReview: run.workFile,
		})}`,
	].join("\n\n");
}

export class AutomationRuns {
	private readonly runs = new Map<string, StoredRun>();
	private readonly live = new Map<string, LiveRun>();
	// Shutdown waits for resource acquisition/disposal, not for canceled model responses.
	private readonly resources = new Set<Promise<unknown>>();
	// The same starts and closes, grouped by run. They can outlive Stop, so Delete waits for them.
	private readonly settling = new Map<string, Set<Promise<unknown>>>();
	private readonly now: () => number;
	private closed = false;
	private pendingHistoryArchive: "move" | "copy" | undefined;
	private historyLock?: DatabaseSync;
	historyIssue?: string;
	/**
	 * Set while the durable history is behind what this Dashboard knows. Unlike `historyIssue`,
	 * which means Automate cannot be trusted at all, this only means records may need another
	 * write. Any successful save clears it, so a transient storage fault heals itself.
	 */
	saveIssue?: string;

	private warn(message: string): void {
		(this.options.warn ?? console.warn)(message);
	}

	constructor(private readonly options: Options) {
		this.now = options.now ?? Date.now;
		const file = options.historyFile;
		if (file !== undefined) {
			let lock: DatabaseSync | undefined;
			try {
				mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
				// Hold an OS-backed writer lock for the lifetime of the in-memory snapshot.
				// The sidecar is only a mutex; JSON history stays in its original format.
				lock = new DatabaseSync(`${file}.lock`);
				lock.exec("BEGIN IMMEDIATE");
				this.historyLock = lock;
			} catch (err) {
				lock?.close();
				this.historyIssue =
					(err as { errcode?: number }).errcode === 5
						? "Another Dashboard is using this automation history. Restart this Dashboard after closing the other one."
						: "Could not lock automation history. Check storage and restart Dashboard.";
				this.warn(`${this.historyIssue} (${String(err)})`);
				return;
			}
		}
		this.loadHistory();
	}

	/** Confirmed corruption can be archived; a read failure is not evidence of corruption. */
	private loadHistory(): void {
		const file = this.options.historyFile;
		if (file === undefined) return;
		const warn = (message: string) => this.warn(message);
		let text: string;
		try {
			text = this.readHistory(file);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
			this.historyIssue =
				"Could not read automation history. The original was left in place. Check storage and restart Dashboard.";
			warn(`${this.historyIssue} (${String(err)})`);
			return;
		}
		let rows: unknown;
		try {
			rows = JSON.parse(text);
		} catch (err) {
			warn(
				`Automation history at ${file} is not readable JSON (${String(err)}); moving it aside and starting without history.`,
			);
			this.quarantineHistory(file, warn);
			return;
		}
		if (!Array.isArray(rows)) {
			warn(`Automation history at ${file} is not a list; moving it aside and starting without history.`);
			this.quarantineHistory(file, warn);
			return;
		}
		let interrupted = false;
		const rejected: string[] = [];
		rows.forEach((row, index) => {
			if (!stored(row) || this.runs.has(row.id)) {
				rejected.push(
					typeof (row as { id?: unknown })?.id === "string"
						? String((row as { id: string }).id)
						: `entry ${index}`,
				);
				return;
			}
			this.runs.set(row.id, row);
			if (row.status === "working" || row.status === "reviewing") {
				const endedDuring = row.status;
				row.status = "interrupted";
				row.endedAt = this.now();
				row.report = interruptionReport(
					row,
					"Interrupted by dashboard restart; work was not resumed.",
					endedDuring,
				);
				interrupted = true;
			}
		});
		if (rejected.length > 0) {
			warn(
				`Automation history at ${file} rejected ${rejected.length} record(s): ${rejected.join(", ")}. Keeping valid records and archiving the original before replacement.`,
			);
			// A mixed file is still recoverable. Keep it at the canonical path until the repaired
			// history can replace it atomically, even if this process stops before saving again.
			this.pendingHistoryArchive = "copy";
		}
		if (!(interrupted || rejected.length > 0)) return;
		if (!this.persist("repaired automation history")) {
			warn(
				`Recovered runs are available in memory until a later write can save them. The original stays available for the next startup.`,
			);
		}
	}

	private readHistory(path: string): string {
		return readFileSync(path, "utf8");
	}

	/** Archive the original history with a sortable, filesystem-safe timestamp. */
	private archiveHistory(file: string, mode: "move" | "copy"): void {
		const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
		let target = `${file}.corrupt-${stamp}`;
		for (let attempt = 1; existsSync(target); attempt++) target = `${file}.corrupt-${stamp}-${attempt}`;
		if (mode === "copy") copyFileSync(file, target, constants.COPYFILE_EXCL);
		else renameSync(file, target);
		this.pendingHistoryArchive = undefined;
	}

	private quarantineHistory(file: string, warn: (message: string) => void): void {
		try {
			this.archiveHistory(file, "move");
		} catch (err) {
			this.pendingHistoryArchive = "move";
			warn(
				`Automation history at ${file} could not be moved aside (${String(err)}); leaving the original untouched.`,
			);
		}
	}

	/**
	 * Durable write that never ends a run. History is the record the owner reads afterwards, so a
	 * failed write is reported and left for a later write to heal rather than thrown at the work
	 * that already succeeded. Only launch keeps the hard-fail contract: starting a run whose record
	 * cannot be written is worse than not starting it.
	 */
	private persist(what: string): boolean {
		try {
			this.save();
			return true;
		} catch (err) {
			this.saveIssue =
				"Dashboard could not save automation history. Run records and final reports may be out of date after a restart.";
			this.warn(
				`Could not save ${what} (${String(err)}). It stays in this Dashboard and is written again with the next history save.`,
			);
			return false;
		}
	}

	private save(runs: Iterable<StoredRun> = this.runs.values()): void {
		const path = this.options.historyFile;
		if (path === undefined) return;
		if (this.historyIssue || !this.historyLock) throw new Error(this.historyIssue ?? "Automation history is closed.");
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		const temp = `${path}.${randomUUID()}.tmp`;
		try {
			writeFileSync(temp, `${JSON.stringify([...runs])}\n`, { mode: 0o600, flag: "wx" });
			if (this.pendingHistoryArchive) this.archiveHistory(path, this.pendingHistoryArchive);
			renameSync(temp, path);
			// Every write replaces the whole snapshot, so a successful one also repairs whatever a
			// earlier failure left unsaved.
			if (this.saveIssue !== undefined) {
				this.saveIssue = undefined;
				this.warn("Automation history is back in sync with the runs in this Dashboard.");
			}
		} catch (error) {
			try {
				rmSync(temp, { force: true });
			} catch (cleanupError) {
				this.warn(`Could not remove temporary automation history ${temp}: ${String(cleanupError)}`);
			}
			throw error;
		}
	}

	list(owner: string): AutomationRun[] {
		return [...this.runs.values()].filter((run) => run.owner === owner).map(snapshot);
	}

	get(owner: string, id: string): AutomationRun | undefined {
		const run = this.runs.get(id);
		return run?.owner === owner ? snapshot(run) : undefined;
	}

	/** The runtime of the role that is working or reviewing now, per live run. */
	async activeSessions(owner: string): Promise<Record<string, RuntimeInfoDto>> {
		const rows = await Promise.all(
			[...this.live.values()]
				.filter(({ run }) => run.owner === owner)
				.map(async (live) => {
					const { run } = live;
					const file = run.lastSession?.startsWith("guard-")
						? run.guardFiles[Number(run.lastSession.slice(6))]
						: run.workFile;
					const runtime = file && (await this.describe(live, file));
					return runtime ? [[live.run.id, runtime] as const] : [];
				}),
		);
		return Object.fromEntries(rows.flat());
	}

	/** The live runtime behind one of a run's role transcripts, while its process is open. */
	async liveRuntime(owner: string, id: string, file: string): Promise<RuntimeInfoDto | undefined> {
		const live = this.live.get(id);
		return live?.run.owner === owner ? this.describe(live, file) : undefined;
	}

	private async describe(live: LiveRun, file: string): Promise<RuntimeInfoDto | undefined> {
		const child = [...live.children].find((item) => item.file === file);
		if (!child?.describe) return undefined;
		try {
			const runtime = await child.describe();
			return this.current(live) && live.children.has(child) ? runtime : undefined;
		} catch (err) {
			// A review or a cancellation can close the child during the RPC.
			if (this.current(live) && live.children.has(child)) throw err;
			return undefined;
		}
	}

	launch(
		owner: string,
		id: string,
		setupFile: string,
		draft: AutomationDraft,
		setupSession?: AutomationRun["setupSession"],
	): AutomationRun {
		if (this.closed) throw new Error("Automation service closed");
		if (this.runs.has(id)) throw new Error("Automation already launched for this setup");
		const run: StoredRun = {
			id,
			owner,
			setupFile,
			...(setupSession ? { setupSession: { ...setupSession } } : {}),
			draft: structuredClone(draft),
			status: "working",
			startedAt: this.now(),
			compactions: 0,
			decisions: [],
			guardFiles: [],
		};
		this.runs.set(run.id, run);
		try {
			this.save();
		} catch (err) {
			this.runs.delete(run.id);
			throw err;
		}
		const live: LiveRun = { run, children: new Set(), cancel: new AbortController(), counts: new Map() };
		this.live.set(run.id, live);
		void this.loop(live).catch((err) => {
			if (!this.current(live)) return;
			// Preflight can fail before either agent starts. After that, review errors
			// leave the run in review rather than substituting a host decision.
			this.finish(live, "failed", `Automation failed to start: ${errorMessage(err)}`);
		});
		return snapshot(run);
	}

	/** Every role transcript the run started. Runs saved before `roleFiles` existed list only reviewed ones. */
	roleFiles(owner: string, id: string): string[] {
		const run = this.runs.get(id);
		if (run?.owner !== owner) throw new AutomationNotFound("Automation not found");
		const files = [run.workFile, ...run.guardFiles, ...(run.roleFiles ?? [])];
		return [...new Set(files.filter((file): file is string => file !== undefined))];
	}

	/**
	 * Wait until no role of this run is still starting or closing. A role that was starting when
	 * the run stopped records its transcript only once it starts, so call this before `roleFiles`.
	 */
	async settled(owner: string, id: string): Promise<void> {
		if (this.runs.get(id)?.owner !== owner) throw new AutomationNotFound("Automation not found");
		for (let pending = this.settling.get(id); pending; pending = this.settling.get(id)) {
			await Promise.allSettled(pending);
		}
	}

	delete(owner: string, id: string): void {
		const run = this.runs.get(id);
		if (run?.owner !== owner) throw new AutomationNotFound("Automation not found");
		if (this.live.has(id)) throw new AutomationBusy("Cannot delete a running automation");
		if (this.settling.has(id))
			throw new AutomationBusy("Cannot delete an automation while its sessions are starting or closing");
		this.save([...this.runs.values()].filter((row) => row !== run));
		this.runs.delete(id);
	}

	private current(live: LiveRun): boolean {
		return this.live.get(live.run.id) === live;
	}

	private track<T>(live: LiveRun, task: Promise<T>): Promise<T> {
		const { id } = live.run;
		const pending = this.settling.get(id) ?? new Set();
		this.settling.set(id, pending);
		pending.add(task);
		this.resources.add(task);
		return task.finally(() => {
			this.resources.delete(task);
			pending.delete(task);
			if (pending.size === 0 && this.settling.get(id) === pending) this.settling.delete(id);
		});
	}

	private acquire(live: LiveRun, role: Role): Promise<Child | undefined> {
		const { draft } = live.run;
		let acquired: Child | undefined;
		// Count each compaction when it completes, so Run details stays current during a long turn.
		const compacted = () => {
			if (acquired && this.tally(live, acquired.file)) this.persist("a compaction count");
		};
		return this.track(
			live,
			this.options
				.start(draft.cwd, role, structuredClone(draft[role]), live.run.owner, compacted)
				.then(async (child) => {
					// Record the transcript before anything can end the run, so Delete can find it even
					// when the role never gets a turn: the first Guard, or a role that started after Stop.
					const { run } = live;
					if (!run.roleFiles?.includes(child.file)) {
						run.roleFiles = [...(run.roleFiles ?? []), child.file];
						this.persist("a role transcript reference");
					}
					if (!this.current(live)) {
						await child.close();
						return undefined;
					}
					live.children.add(child);
					acquired = child;
					return child;
				}),
		);
	}

	/**
	 * Re-read a role transcript and add the compactions saved since its last count. Returns true
	 * when the run's total changed. An unreadable transcript is skipped; the next count re-reads it.
	 */
	private tally(live: LiveRun, file: string): boolean {
		if (!this.current(live)) return false;
		const count = countCompactions(file);
		if (count === undefined) return false;
		const added = count - (live.counts.get(file) ?? 0);
		live.counts.set(file, count);
		live.run.compactions += added;
		return added !== 0;
	}

	private async release(live: LiveRun, child: Child): Promise<void> {
		live.children.delete(child);
		return this.track(live, child.close());
	}

	private async turn(
		live: LiveRun,
		child: Child,
		message: string,
		feedback?: boolean,
		nudge?: boolean,
	): Promise<AutomationTurnResult> {
		try {
			return await child.turn(message, feedback, nudge);
		} catch (err) {
			return { error: errorMessage(err) };
		} finally {
			// Also catches a compaction whose event did not arrive, such as one before a crash.
			if (this.tally(live, child.file)) this.persist("a compaction count");
		}
	}

	private async loop(live: LiveRun): Promise<void> {
		const { run } = live;
		const work = await this.acquire(live, "orchestrator");
		if (!this.current(live) || !work) return;
		run.workFile = work.file;
		run.lastSession = "work";
		this.persist("the work transcript reference");
		let feedback: string | undefined;
		// Validate both project registries before the first worker turn can make changes.
		let firstGuard = await this.acquire(live, "guard");
		if (!firstGuard) return;
		while (this.current(live)) {
			// Await the settled RPC turn, not an agent_end event. The parent turn limit can
			// pause the worker while its children run; review must wait for their results.
			const evidence = await this.turn(live, work, feedback ?? run.draft.instructions, feedback !== undefined);
			if (!this.current(live)) return;
			run.status = "reviewing";
			run.underReview = workOf(evidence);
			this.persist("the start of a guard review");
			const review = await this.review(live, run.underReview, firstGuard);
			firstGuard = undefined;
			if (!this.current(live) || !review) return;
			const { guard, decision } = review;
			delete run.reviewIssue;
			run.decisions.push({ at: this.now(), ...decision, work: run.underReview });
			delete run.underReview;
			if (decision.action === "stop") {
				this.finish(live, "stopped", decision.report);
				return;
			}
			feedback = decision.report;
			this.persist("an accepted guard decision");
			await this.release(live, guard);
			if (!this.current(live)) return;
			run.status = "working";
			run.lastSession = "work";
			this.persist("the start of the next work turn");
		}
	}

	private async review(live: LiveRun, work: AutomationWork, guard?: Child) {
		const { run } = live;
		let prompt: string | undefined;
		let retryDelay = 1_000;
		while (this.current(live)) {
			let issue: string;
			try {
				guard ??= await this.acquire(live, "guard");
				if (!this.current(live) || !guard) return;
				const nudge = prompt !== undefined;
				if (prompt === undefined) {
					run.lastSession = `guard-${run.guardFiles.length}`;
					run.guardFiles.push(guard.file);
					this.persist("a guard transcript reference");
					prompt = reviewPrompt(run, this.now(), work);
				}
				const { decision, error, inputRequests } = await this.turn(
					live,
					guard,
					prompt,
					undefined,
					nudge || undefined,
				);
				if (decision) return { guard, decision };
				issue =
					error !== undefined
						? `Guard stopped without a decision: ${error}. Retrying the same review.`
						: inputRequests
							? "Guard asked a question. Nobody answers during automation. Reminding it to decide."
							: "Guard stopped without calling a decision tool. Retrying the same review.";
			} catch (err) {
				issue = `Could not start the guard review: ${errorMessage(err)}. Retrying.`;
			}
			if (!this.current(live)) return;
			if (run.reviewIssue !== issue) {
				run.reviewIssue = issue;
				this.persist("a guard review awaiting a decision");
			}
			// Retry transient startup or turn failures without spinning or imposing an attempt limit.
			try {
				await delay(retryDelay, undefined, { signal: live.cancel.signal, ref: false });
			} catch {
				return; // canceled by Stop or Dashboard shutdown
			}
			retryDelay = Math.min(30_000, retryDelay * 2);
		}
	}

	private finish(live: LiveRun, status: "stopped" | "failed" | "interrupted", report: string): boolean {
		// Stop and shutdown can cut a turn short; count the compactions it already saved.
		for (const child of live.children) this.tally(live, child.file);
		this.live.delete(live.run.id);
		live.cancel.abort();
		Object.assign(live.run, { status, endedAt: this.now(), report });
		try {
			return this.persist(`the final report for automation ${live.run.id}`);
		} finally {
			for (const child of live.children) {
				void this.release(live, child).catch((err) => console.error("Failed to close automation session", err));
			}
		}
	}

	stop(owner: string, id: string): { ok: true; warning?: string } {
		if (this.runs.get(id)?.owner !== owner) throw new AutomationNotFound("Automation not found");
		const live = this.live.get(id);
		if (live && !this.finish(live, "stopped", interruptionReport(live.run, "Stopped by user.", live.run.status))) {
			return {
				ok: true,
				warning:
					"Work stopped, but Dashboard could not save its final report. The history may be out of date after a restart.",
			};
		}
		return { ok: true };
	}

	async close(): Promise<void> {
		this.closed = true;
		try {
			for (const live of this.live.values()) {
				this.finish(
					live,
					"interrupted",
					interruptionReport(live.run, "Interrupted by dashboard shutdown.", live.run.status),
				);
			}
			// A shutdown is the last chance to write records a storage fault left behind, and it is
			// the common recovery: writes are healthy again before the next startup reads them.
			if (this.saveIssue !== undefined) this.persist("automation history before shutdown");
		} finally {
			await Promise.allSettled(this.resources);
			const lock = this.historyLock;
			this.historyLock = undefined;
			lock?.close();
		}
	}
}
