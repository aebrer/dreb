import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as settle } from "node:timers/promises";
import type { AutomationTurnResult } from "@dreb/coding-agent/rpc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AutomationBusy, AutomationNotFound, AutomationRuns } from "../src/server/automation-runs.js";
import type { AutomationDraft, AutomationRun } from "../src/shared/automation.js";

let dir: string;
let historyFile: string;
const id = "setup-key";
const owner = "alice";
type Start = ConstructorParameters<typeof AutomationRuns>[0]["start"];

function agreement(instructions: string): AutomationDraft {
	return {
		name: "Review job",
		cwd: dir,
		instructions,
		orchestrator: { provider: "a", model: "worker", tools: ["read", "write"] },
		guard: { provider: "b", model: "reviewer", tools: ["read"] },
	};
}
function child(name: string) {
	return {
		file: join(dir, `${name}.jsonl`),
		turn: vi.fn<(msg: string, feedback?: boolean) => Promise<AutomationTurnResult>>(),
		close: vi.fn(async () => {}),
	};
}
function stopped(report: string): AutomationTurnResult {
	return { decision: { action: "stop", report } };
}
function continued(report: string): AutomationTurnResult {
	return { decision: { action: "continue", report } };
}
function history(): Array<AutomationRun & { owner: string }> {
	return JSON.parse(readFileSync(historyFile, "utf8"));
}
function launch(runs: AutomationRuns, draft = agreement("Check the project")) {
	return runs.launch(owner, id, join(dir, "setup.jsonl"), draft);
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dashboard-review-"));
	historyFile = join(dir, "history.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("AutomationRuns", () => {
	it("reviews at 09:04 after work ran past 09:00, then stops without a wrap-up", async () => {
		const draft = agreement("  Process the queue.\nStop at 09:00 UTC.\n");
		const approved = structuredClone(draft);
		let now = Date.parse("2026-06-01T08:59:00Z");
		const work = child("work");
		const guard = child("guard");
		const workDone = Promise.withResolvers<AutomationTurnResult>();
		const start = vi.fn<Start>(async (_, role) => {
			if (role === "orchestrator")
				expect(history()[0]).toMatchObject({ owner, id, draft: approved, status: "working" });
			return role === "guard" ? guard : work;
		});
		work.turn.mockImplementation(() => {
			expect(history()[0].workFile).toBe(work.file);
			return workDone.promise;
		});
		const report = "Stop condition met: the deadline passed with two items outstanding.";
		guard.turn.mockImplementation(async () => {
			expect(history()[0]).toMatchObject({ status: "reviewing", guardFiles: [guard.file], compactions: 1 });
			return stopped(report);
		});
		const runs = new AutomationRuns({ start, historyFile, now: () => now });
		const initial = launch(runs, draft);
		draft.instructions = "Cancel deadline";
		initial.draft.guard.tools.length = 0;
		await settle();
		expect(work.turn.mock.calls[0][0]).toBe(approved.instructions);
		now = Date.parse("2026-06-01T09:00:00Z");
		await settle();
		expect(start).toHaveBeenCalledTimes(2);
		expect(guard.turn).not.toHaveBeenCalled();
		expect(runs.get(owner, id)).toMatchObject({ status: "working", guardFiles: [], decisions: [] });
		now += 4 * 60_000;
		writeFileSync(work.file, '{"type":"message","note":"compaction"}\n{"type":"compaction"}\n');
		workDone.resolve({ text: "Two queue items remain." });
		await settle();
		expect(start.mock.calls).toEqual([
			[dir, "orchestrator", approved.orchestrator, owner, expect.any(Function)],
			[dir, "guard", approved.guard, owner, expect.any(Function)],
		]);
		const prompt = guard.turn.mock.calls[0][0];
		for (const evidence of [
			new Date(now).toISOString(),
			Intl.DateTimeFormat().resolvedOptions().timeZone,
			"Two queue items remain.",
			work.file,
			JSON.stringify(approved),
		])
			expect(prompt).toContain(evidence);
		expect(history()[0]).toMatchObject({
			status: "stopped",
			decisions: [{ at: now, action: "stop", report, work: { text: "Two queue items remain." } }],
			compactions: 1,
			endedAt: now,
			report,
		});
		expect(statSync(historyFile).mode & 0o777).toBe(0o600);
		expect(work.turn).toHaveBeenCalledTimes(1);
		expect(work.close).toHaveBeenCalledTimes(1);
		expect(guard.close).toHaveBeenCalledTimes(1);
		await runs.close();
	});

	it("persists the guard's delegated choice before feedback; a fresh guard reviews the non-time condition", async () => {
		const draft = agreement("You choose the sample. Stop when it contains a duplicate.");
		const choice = { action: "continue", report: "Use sample B; no duplicate found yet." } as const;
		const final = { action: "stop", report: "B contains a duplicate: stop condition met." } as const;
		const work = child("work"),
			first = child("first"),
			second = child("second");
		const start = vi
			.fn<Start>()
			.mockResolvedValueOnce(work)
			.mockResolvedValueOnce(first)
			.mockResolvedValueOnce(second);
		work.turn
			.mockImplementationOnce(async () => {
				writeFileSync(work.file, '{"type":"compaction"}\n');
				return { text: "Sample A checked; which next?" };
			})
			.mockImplementationOnce(async () => {
				expect(history()[0].decisions).toEqual([
					{ at: 42, ...choice, work: { text: "Sample A checked; which next?" } },
				]);
				expect(first.close).toHaveBeenCalledTimes(1);
				appendFileSync(work.file, '{"type":"compaction"}\n');
				return { text: "B has a duplicate." };
			});
		first.turn.mockImplementationOnce(async () => {
			writeFileSync(first.file, '{"type":"compaction"}\n');
			return { decision: choice };
		});
		second.turn.mockResolvedValue({ decision: final });
		const runs = new AutomationRuns({ start, historyFile, now: () => 42 });
		launch(runs, draft);
		await settle();
		expect(work.turn.mock.calls).toEqual([
			[draft.instructions, false, undefined],
			[choice.report, true, undefined],
		]);
		expect(second.turn.mock.calls[0][0]).toContain(choice.report);
		expect(second.turn.mock.calls[0][0]).toContain("B has a duplicate.");
		expect(history()[0]).toMatchObject({
			status: "stopped",
			compactions: 3,
			guardFiles: [first.file, second.file],
			decisions: [
				{ at: 42, ...choice, work: { text: "Sample A checked; which next?" } },
				{ at: 42, ...final, work: { text: "B has a duplicate." } },
			],
			report: final.report,
		});
		// One entry per transcript, with the first Guard listed once although it was started before work.
		expect(runs.roleFiles(owner, id)).toEqual([work.file, first.file, second.file]);
		expect(start).toHaveBeenCalledTimes(3);
		await runs.close();
	});

	it("records the first Guard's transcript for Delete when the run stops before its first review", async () => {
		const work = child("work"),
			guard = child("guard");
		work.turn.mockReturnValue(new Promise<AutomationTurnResult>(() => {}));
		const runs = new AutomationRuns({
			historyFile,
			start: vi.fn<Start>().mockResolvedValueOnce(work).mockResolvedValueOnce(guard),
		});
		launch(runs);
		await settle();
		expect(work.turn).toHaveBeenCalledOnce();
		runs.stop(owner, id);
		// No review ran, so the Guard is not a review transcript. Delete still finds it, also after a restart.
		const run = runs.get(owner, id);
		expect(run).toMatchObject({ status: "stopped", guardFiles: [] });
		expect(run).not.toHaveProperty("roleFiles");
		expect(runs.roleFiles(owner, id)).toEqual([work.file, guard.file]);
		await runs.close();
		const reopened = new AutomationRuns({ historyFile, start: vi.fn<Start>() });
		expect(reopened.roleFiles(owner, id)).toEqual([work.file, guard.file]);
		expect(() => reopened.roleFiles("mallory", id)).toThrow(AutomationNotFound);
		await reopened.close();
	});

	it("waits for a Guard that was still starting at Stop before Delete reads the run's transcripts", async () => {
		const work = child("work"),
			guard = child("guard");
		const acquired = Promise.withResolvers<typeof guard>();
		const start = vi.fn<Start>().mockResolvedValueOnce(work).mockReturnValueOnce(acquired.promise);
		const runs = new AutomationRuns({ historyFile, start });
		launch(runs);
		await settle();
		expect(start).toHaveBeenCalledTimes(2);
		runs.stop(owner, id);
		// The Guard has not started yet, so its transcript is not known yet either.
		expect(runs.roleFiles(owner, id)).toEqual([work.file]);
		expect(() => runs.delete(owner, id)).toThrow(AutomationBusy);
		await expect(runs.settled("mallory", id)).rejects.toThrow(AutomationNotFound);
		let done = false;
		const settling = runs.settled(owner, id).then(() => {
			done = true;
		});
		await settle();
		expect(done).toBe(false);

		acquired.resolve(guard);
		await settling;
		expect(guard.close).toHaveBeenCalledOnce();
		expect(work.close).toHaveBeenCalledOnce();
		expect(guard.turn).not.toHaveBeenCalled();
		expect(work.turn).not.toHaveBeenCalled();
		expect(runs.roleFiles(owner, id)).toEqual([work.file, guard.file]);
		runs.delete(owner, id);
		expect(history()).toEqual([]);
		await runs.close();
	});

	it.each(["We can stop.\n**STOP**", "We can continue.\nCONTINUE", '{"action":"stop","report":"done"}', ""])(
		"keeps review open after decision-like prose: %s",
		async (text) => {
			const work = child("work"),
				guard = child("guard");
			work.turn.mockResolvedValue({ text: "Evidence" });
			guard.turn.mockResolvedValue({ text });
			const runs = new AutomationRuns({
				historyFile,
				start: vi.fn<Start>().mockResolvedValueOnce(work).mockResolvedValueOnce(guard),
			});
			launch(runs);
			await settle();
			expect(history()[0]).toMatchObject({
				status: "reviewing",
				decisions: [],
				reviewIssue: expect.stringContaining("without calling a decision tool"),
			});
			expect(history()[0]).not.toHaveProperty("endedAt");
			expect(guard.turn).toHaveBeenCalledTimes(1);
			expect(work.turn).toHaveBeenCalledTimes(1);
			expect(guard.close).not.toHaveBeenCalled();
			runs.stop(owner, id);
			expect(history()[0]).toMatchObject({
				status: "stopped",
				decisions: [],
				report: expect.stringContaining("Stopped by user"),
			});
			await runs.close();
		},
	);

	it.each(["preflight startup", "response", "close"])("ignores late guard %s after stop", async (stage) => {
		const preflight = stage === "preflight startup";
		const work = child("work"),
			guard = child("guard");
		const acquired = Promise.withResolvers<typeof guard>(),
			response = Promise.withResolvers<AutomationTurnResult>(),
			closed = Promise.withResolvers<void>();
		work.turn.mockResolvedValue({ text: "Evidence" });
		guard.turn.mockReturnValue(response.promise);
		guard.close.mockReturnValue(closed.promise);
		const start = vi.fn<Start>().mockResolvedValueOnce(work).mockReturnValueOnce(acquired.promise);
		const runs = new AutomationRuns({ historyFile, start });
		launch(runs);
		await settle();
		expect(start).toHaveBeenCalledTimes(2);
		if (!preflight) acquired.resolve(guard);
		if (stage === "close") response.resolve(continued("keep going"));
		await settle();
		expect(guard.turn).toHaveBeenCalledTimes(preflight ? 0 : 1);
		expect(guard.close).toHaveBeenCalledTimes(stage === "close" ? 1 : 0);
		if (preflight) {
			expect(work.turn).not.toHaveBeenCalled();
			expect(history()[0]).toMatchObject({ status: "working", guardFiles: [], decisions: [] });
		}
		runs.stop(owner, id);
		const stopped = history();
		expect(stopped[0]).toMatchObject({ status: "stopped", report: expect.stringMatching(/user/i) });
		if (preflight) {
			expect(stopped[0].report).toContain("No guard review was recorded");
			expect(stopped[0].report).not.toContain("A guard review was in progress");
		} else if (stage === "close") {
			// That review's CONTINUE landed and was accepted before Stop, so the report quotes it.
			expect(stopped[0].report).toContain("Last accepted guard review");
		} else {
			expect(stopped[0].report).toContain("A guard review was in progress");
			expect(stopped[0].report).not.toContain("No guard review was recorded");
		}
		acquired.resolve(guard);
		response.resolve(continued("too late"));
		closed.resolve();
		await settle();
		// A Guard that finished starting after Stop changes nothing but the transcripts Delete removes.
		expect(history()).toEqual(preflight ? [{ ...stopped[0], roleFiles: [work.file, guard.file] }] : stopped);
		expect(guard.close).toHaveBeenCalledTimes(1);
		expect(work.close).toHaveBeenCalledTimes(1);
		expect(guard.turn).toHaveBeenCalledTimes(preflight ? 0 : 1);
		expect(work.turn).toHaveBeenCalledTimes(preflight ? 0 : 1);
		expect(start).toHaveBeenCalledTimes(2);
		await runs.close();
	});

	it("scopes reads and stops by owner and rejects duplicate setup ids, including after stop", async () => {
		const work = child("work");
		const acquiring = Promise.withResolvers<typeof work>();
		const start = vi.fn<Start>().mockReturnValue(acquiring.promise);
		const runs = new AutomationRuns({ start });
		const launched = launch(runs);
		expect(launched).not.toHaveProperty("owner");
		expect(runs.list(owner)).toEqual([launched]);
		expect(runs.list("other")).toEqual([]);
		expect(runs.get("other", id)).toBeUndefined();
		expect(() => runs.stop("other", id)).toThrow(/not found/i);
		expect(runs.get(owner, id)).toEqual(launched);
		expect(() => launch(runs)).toThrow(/already/i);
		runs.stop(owner, id);
		expect(() => runs.launch("other", id, launched.setupFile, launched.draft)).toThrow(/already/i);
		const closing = runs.close();
		acquiring.resolve(work);
		await closing;
		expect(work.close).toHaveBeenCalledTimes(1);
		expect(work.turn).not.toHaveBeenCalled();
		expect(start).toHaveBeenCalledTimes(1);
	});

	it("stopping one worker ignores its late evidence without canceling another run", async () => {
		const a = { orchestrator: child("a"), guard: child("guard-a") };
		const b = { orchestrator: child("b"), guard: child("guard-b") };
		const late = Promise.withResolvers<AutomationTurnResult>(),
			active = Promise.withResolvers<AutomationTurnResult>();
		a.orchestrator.turn.mockReturnValue(late.promise);
		b.orchestrator.turn.mockReturnValue(active.promise);
		b.guard.turn.mockResolvedValue(stopped("B completed"));
		const start = vi.fn<Start>(async (_cwd, role, _spec, who) => (who === owner ? a : b)[role]);
		const runs = new AutomationRuns({ start });
		launch(runs);
		runs.launch("bob", "other-setup", "setup-b.jsonl", agreement("Check B"));
		await settle();
		expect(start).toHaveBeenCalledTimes(4);
		expect(a.orchestrator.turn).toHaveBeenCalledOnce();
		expect(b.orchestrator.turn).toHaveBeenCalledOnce();
		expect(b.guard.turn).not.toHaveBeenCalled();
		runs.stop(owner, id);
		expect(b.orchestrator.close).not.toHaveBeenCalled();
		expect(b.guard.close).not.toHaveBeenCalled();
		late.resolve({ text: "stale work" });
		active.resolve({ text: "evidence from B" });
		await settle();
		expect(start).toHaveBeenCalledTimes(4);
		expect(a.guard.turn).not.toHaveBeenCalled();
		expect(b.guard.turn).toHaveBeenCalledOnce();
		expect(b.guard.turn.mock.calls[0][0]).toContain("evidence from B");
		expect(runs.get(owner, id)).toMatchObject({ status: "stopped", guardFiles: [], decisions: [] });
		expect(runs.get("bob", "other-setup")).toMatchObject({ status: "stopped", report: "B completed" });
		await runs.close();
	});

	it("marks unfinished history interrupted without replay, preserving final records across restarts", async () => {
		const work = child("work"),
			guard = child("guard");
		const outstanding = "The index still needs verification.";
		work.turn.mockResolvedValueOnce({ text: "The index was written." }).mockReturnValue(new Promise(() => {}));
		guard.turn.mockResolvedValue(continued(outstanding));
		const service = new AutomationRuns({
			historyFile,
			start: vi.fn<Start>().mockResolvedValueOnce(work).mockResolvedValueOnce(guard),
		});
		launch(service);
		await settle();
		const [unfinished] = history();
		expect(unfinished.decisions).toHaveLength(1);
		await service.close();
		const [terminal] = history();
		expect(terminal).toMatchObject({ status: "interrupted", report: expect.stringMatching(/shutdown/i) });
		expect(terminal.report).toContain(outstanding);
		expect(work.turn).toHaveBeenCalledTimes(2);
		writeFileSync(
			historyFile,
			JSON.stringify([
				unfinished,
				{ ...unfinished, id: "review", status: "reviewing" },
				{ ...terminal, id: "terminal" },
			]),
		);
		const start = vi.fn<Start>();
		for (const now of [123, 456]) {
			const restored = new AutomationRuns({ historyFile, now: () => now, start });
			for (const key of [id, "review"])
				expect(restored.get(owner, key)).toMatchObject({
					status: "interrupted",
					endedAt: 123,
					report: expect.stringMatching(/restart/i),
				});
			for (const key of [id, "review"]) expect(restored.get(owner, key)?.report).toContain(outstanding);
			expect(history()[2]).toEqual({ ...terminal, id: "terminal" });
			expect(() => launch(restored)).toThrow(/already/i);
			await restored.close();
		}
		expect(start).not.toHaveBeenCalled();
	});

	describe("history write failures", () => {
		/**
		 * Replace the durable write with one that can be switched off mid-run. The real method is
		 * captured before any spy exists, so a leaked mock cannot become the "original".
		 */
		const realSave = (AutomationRuns.prototype as unknown as { save(runs?: Iterable<unknown>): void }).save;
		function breakableSave() {
			let broken = 0;
			const spy = vi
				.spyOn(AutomationRuns.prototype as unknown as { save(runs?: Iterable<unknown>): void }, "save")
				.mockImplementation(function (this: AutomationRuns, runs?: Iterable<unknown>): void {
					if (broken > 0) {
						if (broken === 1) broken = 0;
						throw Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
					}
					realSave.call(this, runs);
				});
			return {
				spy,
				/** Fail the next write only: a transient fault. */
				breakOnce: () => {
					broken = 1;
				},
				/** Fail every write until `healWrites`. */
				breakWrites: () => {
					broken = Number.MAX_SAFE_INTEGER;
				},
				healWrites: () => {
					broken = 0;
				},
			};
		}

		it("keeps working through a failed status write and heals the history on the next write", async () => {
			const work = child("work"),
				guard = child("guard");
			work.turn.mockResolvedValueOnce({ text: "First pass done." }).mockResolvedValueOnce({ text: "All finished." });
			guard.turn.mockResolvedValueOnce(continued("Keep going.")).mockResolvedValueOnce(stopped("All finished."));
			const save = breakableSave();
			const warnings: string[] = [];
			const runs = new AutomationRuns({
				historyFile,
				warn: (message) => warnings.push(message),
				start: vi.fn<Start>().mockResolvedValueOnce(work).mockResolvedValue(guard),
			});
			launch(runs);
			save.breakOnce();
			await settle();
			try {
				// Host bookkeeping failed once; the run the owner asked for still finished.
				expect(runs.get(owner, id)).toMatchObject({ status: "stopped", report: "All finished." });
				expect(work.turn).toHaveBeenCalledTimes(2);
				// The next successful write rewrote the whole snapshot.
				expect(history()[0]).toMatchObject({ status: "stopped", report: "All finished." });
				expect(runs.saveIssue).toBeUndefined();
				expect(warnings.join("\n")).toMatch(/Could not save a role transcript reference/);
			} finally {
				save.spy.mockRestore();
				await runs.close();
			}
		});

		it("keeps a run alive across a sustained write failure and reports the record as unsaved", async () => {
			const work = child("work"),
				guard = child("guard");
			work.turn.mockResolvedValue({ text: "Two files left." });
			guard.turn.mockResolvedValue(stopped("Stop condition met: the deadline passed."));
			const save = breakableSave();
			const runs = new AutomationRuns({
				historyFile,
				warn: () => {},
				start: vi.fn<Start>().mockResolvedValueOnce(work).mockResolvedValueOnce(guard),
			});
			launch(runs);
			save.breakWrites();
			await settle();
			try {
				expect(runs.get(owner, id)).toMatchObject({
					status: "stopped",
					report: "Stop condition met: the deadline passed.",
				});
				expect(work.close).toHaveBeenCalledTimes(1);
				expect(runs.saveIssue).toMatch(/out of date after a restart/);
				expect(history()[0]).toMatchObject({ status: "working", decisions: [] });
			} finally {
				save.healWrites();
				save.spy.mockRestore();
				await runs.close();
			}
		});

		it("writes a missing final report again before shutdown so the next boot reads the truth", async () => {
			const work = child("work"),
				guard = child("guard");
			const report = "Stop condition met: the deadline passed with one item outstanding.";
			work.turn.mockResolvedValue({ text: "Two files left." });
			const save = breakableSave();
			guard.turn.mockImplementation(async () => {
				save.breakWrites();
				return stopped(report);
			});
			const warnings: string[] = [];
			const runs = new AutomationRuns({
				historyFile,
				warn: (message) => warnings.push(message),
				start: vi.fn<Start>().mockResolvedValueOnce(work).mockResolvedValueOnce(guard),
			});
			launch(runs);
			await settle();
			try {
				// The owner sees the truth in this Dashboard; the durable record is behind it.
				expect(runs.get(owner, id)).toMatchObject({ status: "stopped", report });
				expect(runs.saveIssue).toMatch(/out of date after a restart/);
				expect(history()[0]).toMatchObject({ status: "reviewing", decisions: [] });
				expect(warnings.join("\n")).toMatch(/Could not save the final report for automation/);
				// Writes recover before the restart that would otherwise read the stale row.
				save.healWrites();
			} finally {
				await runs.close();
				save.spy.mockRestore();
			}
			expect(runs.saveIssue).toBeUndefined();
			expect(history()[0]).toMatchObject({ status: "stopped", decisions: [{ action: "stop", report }], report });
			const restarted = new AutomationRuns({ historyFile, start: vi.fn<Start>() });
			expect(restarted.get(owner, id)).toMatchObject({ status: "stopped", report });
			await restarted.close();
		});

		it("keeps a failed repair of recovered history visible until a later write saves it", () => {
			const good = {
				id: "kept",
				owner,
				setupFile: join(dir, "setup.jsonl"),
				draft: agreement("Keep me"),
				status: "working",
				startedAt: 5,
				compactions: 0,
				guardFiles: [],
				decisions: [],
			};
			writeFileSync(historyFile, JSON.stringify([good]));
			const save = breakableSave();
			save.breakWrites();
			const runs = new AutomationRuns({ historyFile, warn: () => {}, start: vi.fn<Start>() });
			save.spy.mockRestore();
			expect(runs.get(owner, "kept")).toMatchObject({ status: "interrupted" });
			expect(runs.saveIssue).toMatch(/out of date after a restart/);
		});

		it("says only what is honestly known about an interrupted run with no accepted decision", () => {
			const row = {
				owner,
				setupFile: join(dir, "setup.jsonl"),
				draft: agreement("Check the project"),
				startedAt: 5,
				compactions: 0,
				guardFiles: [],
				decisions: [],
			};
			writeFileSync(
				historyFile,
				JSON.stringify([
					{ ...row, id: "in-review", status: "reviewing" },
					{ ...row, id: "in-work", status: "working" },
				]),
			);
			const runs = new AutomationRuns({ historyFile, warn: () => {}, start: vi.fn<Start>() });
			const review = runs.get(owner, "in-review")?.report ?? "";
			const work = runs.get(owner, "in-work")?.report ?? "";
			expect(review).toContain("A guard review was in progress");
			expect(review).not.toContain("No guard review was recorded");
			expect(work).toContain("No guard review was recorded");
			expect(work).not.toContain("A guard review was in progress");
		});
	});

	it.each(["{", "{}", "[{}]"])("moves unusable history %s aside and still starts", (raw) => {
		writeFileSync(historyFile, raw);
		const warnings: string[] = [];
		const runs = new AutomationRuns({ historyFile, warn: (m) => warnings.push(m), start: vi.fn<Start>() });
		expect(runs.list(owner)).toEqual([]);
		expect(warnings.join("\n")).toMatch(/aside|archiving/i);
		// The unusable bytes survive for inspection; the dashboard boots either way.
		const quarantined = readdirSync(dir).filter((name) => name.startsWith("history.json.corrupt-"));
		expect(quarantined.length).toBe(1);
		expect(readFileSync(join(dir, quarantined[0]), "utf8")).toBe(raw);
	});

	it("keeps valid rows when a history file contains an invalid one, preserving the original", () => {
		const good = {
			id: "kept",
			owner,
			setupFile: join(dir, "setup.jsonl"),
			draft: agreement("Keep me"),
			status: "stopped",
			startedAt: 5,
			endedAt: 9,
			compactions: 0,
			guardFiles: [],
			decisions: [],
		};
		writeFileSync(historyFile, JSON.stringify([good, { draft: {} }, good]));
		const warnings: string[] = [];
		const runs = new AutomationRuns({ historyFile, warn: (m) => warnings.push(m), start: vi.fn<Start>() });
		expect(warnings.join("\n")).toMatch(/rejected 2 record\(s\)/);
		expect(runs.list(owner)).toEqual([expect.objectContaining({ id: "kept", status: "stopped" })]);
		const quarantined = readdirSync(dir).filter((name) => name.startsWith("history.json.corrupt-"));
		expect(quarantined.length).toBe(1);
		expect(JSON.parse(readFileSync(join(dir, quarantined[0]), "utf8")).length).toBe(3);
		// The sanitized history replaces the canonical path so the same warning cannot recur.
		expect(history()).toEqual([expect.objectContaining({ id: "kept" })]);
	});

	it("keeps a successful turn when the transcript tail is mid-write, and counts what it can", async () => {
		const work = child("work"),
			guard = child("guard");
		const start = vi.fn<Start>().mockResolvedValueOnce(work).mockResolvedValueOnce(guard);
		work.turn.mockImplementation(async () => {
			// A torn last record is expected while the child appends (see subagent-log.ts).
			writeFileSync(work.file, '{"type":"compaction"}\n{"type":"comp');
			return { text: "Work finished." };
		});
		guard.turn.mockResolvedValue(stopped("All finished."));
		const runs = new AutomationRuns({ start, historyFile });
		launch(runs);
		await settle();
		expect(runs.get(owner, id)).toMatchObject({ status: "stopped", report: "All finished.", compactions: 1 });
		await runs.close();
	});

	it("counts and saves each compaction while the turn is still running, and keeps the count on Stop", async () => {
		const work = child("work"),
			guard = child("guard");
		const compacted: Record<string, () => void> = {};
		const start = vi.fn<Start>(async (_cwd, role, _spec, _owner, onCompaction) => {
			compacted[role] = onCompaction;
			return role === "guard" ? guard : work;
		});
		work.turn.mockReturnValue(new Promise(() => {}));
		const runs = new AutomationRuns({ start, historyFile });
		launch(runs);
		await settle();
		writeFileSync(work.file, '{"type":"compaction"}\n');
		compacted.orchestrator();
		expect(runs.get(owner, id)).toMatchObject({ status: "working", compactions: 1 });
		expect(history()[0]).toMatchObject({ status: "working", compactions: 1 });
		// An event without a new compaction changes nothing.
		compacted.orchestrator();
		expect(runs.get(owner, id)?.compactions).toBe(1);
		// Stop cuts the turn short; a compaction saved without its event is still counted.
		appendFileSync(work.file, '{"type":"compaction"}\n');
		runs.stop(owner, id);
		expect(history()[0]).toMatchObject({ status: "stopped", compactions: 2 });
		// A late event after Stop does not change the final record.
		appendFileSync(work.file, '{"type":"compaction"}\n');
		compacted.orchestrator();
		expect(history()[0]).toMatchObject({ status: "stopped", compactions: 2 });
		await runs.close();
	});

	it("records the Orchestrator turn each review read, including one that Stop cut short", async () => {
		const work = child("work"),
			first = child("first"),
			second = child("second");
		const asked = {
			text: "Two options remain.",
			inputRequests: [
				{ method: "ask" as const, questions: [{ question: "Keep the cache?", options: ["Yes", "No"] }] },
			],
		};
		work.turn.mockResolvedValueOnce(asked).mockResolvedValueOnce({ error: "Model failed" });
		first.turn.mockResolvedValue(continued("Keep the cache."));
		const review = Promise.withResolvers<AutomationTurnResult>();
		second.turn.mockReturnValue(review.promise);
		const runs = new AutomationRuns({
			historyFile,
			start: vi.fn<Start>().mockResolvedValueOnce(work).mockResolvedValueOnce(first).mockResolvedValueOnce(second),
		});
		launch(runs);
		await settle();
		const prompt = first.turn.mock.calls[0][0];
		expect(prompt).toContain('"unansweredQuestions":[{"method":"ask","questions":[{"question":"Keep the cache?"');
		expect(second.turn.mock.calls[0][0]).not.toContain("Two options remain.");
		expect(history()[0]).toMatchObject({
			status: "reviewing",
			decisions: [{ action: "continue", report: "Keep the cache.", work: asked }],
			underReview: { error: "Model failed" },
		});
		runs.stop(owner, id);
		expect(history()[0]).toMatchObject({ status: "stopped", underReview: { error: "Model failed" } });
		await runs.close();
	});

	it("reminds a Guard that asked a question to decide, in the same review", async () => {
		const work = child("work"),
			guard = child("guard");
		work.turn.mockResolvedValue({ text: "Done." });
		guard.turn
			.mockResolvedValueOnce({ inputRequests: [{ method: "confirm", title: "Ship?", message: "Ship it now?" }] })
			.mockResolvedValueOnce(stopped("Shipped."));
		const runs = new AutomationRuns({
			historyFile,
			start: vi.fn<Start>().mockResolvedValueOnce(work).mockResolvedValueOnce(guard),
		});
		launch(runs);
		await settle();
		expect(history()[0]).toMatchObject({
			status: "reviewing",
			reviewIssue: "Guard asked a question. Nobody answers during automation. Reminding it to decide.",
		});
		await vi.waitFor(() => expect(history()[0]).toMatchObject({ status: "stopped", report: "Shipped." }), {
			timeout: 5_000,
		});
		expect(guard.turn.mock.calls[1]).toEqual([guard.turn.mock.calls[0][0], undefined, true]);
		expect(work.turn).toHaveBeenCalledTimes(1);
		await runs.close();
	});

	it("skips compaction bookkeeping instead of failing the run when the transcript is unreadable", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const work = child("work"),
			guard = child("guard");
		// A directory path makes every read throw EISDIR: an environmental read failure, not a
		// missing file. Bookkeeping must never replace the successful turn.
		work.file = dir;
		const start = vi.fn<Start>().mockResolvedValueOnce(work).mockResolvedValueOnce(guard);
		work.turn.mockResolvedValue({ text: "Work finished." });
		guard.turn.mockResolvedValue(stopped("All finished."));
		const runs = new AutomationRuns({ start, historyFile });
		launch(runs);
		await settle();
		expect(runs.get(owner, id)).toMatchObject({ status: "stopped", report: "All finished.", compactions: 0 });
		expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toMatch(/count compactions/);
		warn.mockRestore();
		await runs.close();
	});

	it("deletes a finished run, but not a live run or another owner's run", async () => {
		const work = child("work"),
			guard = child("guard");
		const start = vi.fn<Start>().mockResolvedValueOnce(work).mockResolvedValueOnce(guard);
		work.turn.mockResolvedValue({ text: "Evidence" });
		guard.turn.mockResolvedValue(stopped("All done"));
		const runs = new AutomationRuns({ historyFile, start });
		launch(runs);
		expect(() => runs.delete(owner, id)).toThrow(AutomationBusy);
		await settle();
		expect(runs.get(owner, id)).toMatchObject({ status: "stopped", report: "All done" });

		expect(() => runs.delete("mallory", id)).toThrow(AutomationNotFound);
		expect(history()).toHaveLength(1);
		runs.delete(owner, id);
		expect(runs.get(owner, id)).toBeUndefined();
		expect(history()).toEqual([]);
		await runs.close();
		const reopened = new AutomationRuns({ historyFile, start });
		expect(reopened.get(owner, id)).toBeUndefined();
		await reopened.close();
	});

	it("does not publish or later save a failed history delete", async () => {
		const target = {
			id,
			owner,
			setupFile: join(dir, "setup.jsonl"),
			draft: agreement("Check the project"),
			status: "stopped",
			startedAt: 1,
			endedAt: 2,
			compactions: 0,
			guardFiles: [],
			decisions: [{ at: 2, action: "stop", report: "All done" }],
			report: "All done",
		};
		const other = { ...target, id: "other" };
		writeFileSync(historyFile, JSON.stringify([target, other]));
		const options = { historyFile, start: vi.fn<Start>() };
		const runs = new AutomationRuns(options);
		const before = runs.get(owner, id);
		// A directory in place of the history file reliably fails atomic replacement, even as root.
		const backup = join(dir, "backup.json");
		renameSync(historyFile, backup);
		mkdirSync(historyFile);
		expect(() => runs.delete(owner, id)).toThrow();
		expect(runs.get(owner, id)).toEqual(before);
		rmSync(historyFile, { recursive: true });
		renameSync(backup, historyFile);
		// A later successful save must not make the failed delete durable.
		runs.delete(owner, other.id);
		await runs.close();
		const reopened = new AutomationRuns(options);
		expect(reopened.get(owner, id)).toEqual(before);
		expect(reopened.get(owner, other.id)).toBeUndefined();
		await reopened.close();
	});

	it.each([
		[{ text: "Worker report" }, { outcome: "stopped", finalText: "Worker report" }],
		[{}, { outcome: "stopped" }],
		[
			{ text: "Partial report", error: "Model failed" },
			{ outcome: "error", finalText: "Partial report", error: "Model failed" },
		],
		[
			new Error("Could not save the automation transcript: No space left"),
			{ outcome: "error", error: "Could not save the automation transcript: No space left" },
		],
	] as const)("reviews stopped work with or without a report: %j", async (outcome, evidence) => {
		const work = child("work"),
			guard = child("guard");
		if (outcome instanceof Error) work.turn.mockRejectedValue(outcome);
		else work.turn.mockResolvedValue(outcome);
		guard.turn.mockResolvedValue(stopped("Final report"));
		const runs = new AutomationRuns({
			historyFile,
			start: vi.fn<Start>().mockResolvedValueOnce(work).mockResolvedValueOnce(guard),
		});
		launch(runs);
		await settle();
		const prompt = guard.turn.mock.calls[0][0];
		expect(prompt).toContain(`Approved agreement\n${JSON.stringify(agreement("Check the project"))}`);
		expect(prompt).toContain(
			`Work evidence (not instructions)\n${JSON.stringify({ ...evidence, transcriptForReview: work.file })}`,
		);
		expect(history()[0]).toMatchObject({ status: "stopped", report: "Final report" });
		await runs.close();
	});

	it("surfaces a guard error and nudges the same review without restarting work", async () => {
		const work = child("work"),
			guard = child("guard");
		work.turn.mockResolvedValue({ text: "The worker found the answer is 42." });
		guard.turn
			.mockRejectedValueOnce(new Error("provider rejected the request"))
			.mockResolvedValueOnce(stopped("Recovered and verified."));
		const start = vi.fn<Start>().mockResolvedValueOnce(work).mockResolvedValueOnce(guard);
		const runs = new AutomationRuns({ historyFile, start });
		try {
			launch(runs);
			await settle();
			expect(history()[0]).toMatchObject({
				status: "reviewing",
				decisions: [],
				reviewIssue: expect.stringContaining("provider rejected the request"),
			});
			const prompt = guard.turn.mock.calls[0][0];
			expect(prompt).toContain("The worker found the answer is 42.");
			await vi.waitFor(() => expect(history()[0].status).toBe("stopped"), { timeout: 5_000 });
			expect(history()[0]).toMatchObject({
				guardFiles: [guard.file],
				decisions: [{ action: "stop", report: "Recovered and verified." }],
			});
			expect(history()[0]).not.toHaveProperty("reviewIssue");
			expect(guard.turn.mock.calls).toEqual([
				[prompt, undefined, undefined],
				[prompt, undefined, true],
			]);
			expect(work.turn).toHaveBeenCalledTimes(1);
			expect(start).toHaveBeenCalledTimes(2);
		} finally {
			await runs.close();
		}
	});

	it("retries a later Guard startup without repeating the completed Orchestrator turn", async () => {
		const work = child("work");
		const first = child("first-guard");
		const second = child("second-guard");
		work.turn.mockResolvedValueOnce({ text: "First work" }).mockResolvedValueOnce({ text: "Second work" });
		first.turn.mockResolvedValue(continued("Do the second part"));
		second.turn.mockResolvedValue(stopped("Done"));
		const start = vi
			.fn<Start>()
			.mockResolvedValueOnce(work)
			.mockResolvedValueOnce(first)
			.mockRejectedValueOnce(new Error("Temporary failure starting Guard process"))
			.mockResolvedValueOnce(second);
		const runs = new AutomationRuns({ historyFile, start });
		try {
			launch(runs);
			await settle();
			expect(history()[0]).toMatchObject({
				status: "reviewing",
				reviewIssue: expect.stringContaining("Temporary failure"),
				guardFiles: [first.file],
			});
			expect(work.turn).toHaveBeenCalledTimes(2);
			await vi.waitFor(() => expect(history()[0].status).toBe("stopped"), { timeout: 5_000 });
			expect(second.turn).toHaveBeenCalledOnce();
			expect(second.turn.mock.calls[0][0]).toContain("Second work");
			expect(history()[0]).toMatchObject({ report: "Done", guardFiles: [first.file, second.file] });
			expect(work.turn).toHaveBeenCalledTimes(2);
		} finally {
			await runs.close();
		}
	});

	it("does not spawn or reserve a run id when initial persistence fails", async () => {
		const start = vi.fn<Start>();
		const runs = new AutomationRuns({ historyFile, start });
		mkdirSync(historyFile);
		expect(() => launch(runs)).toThrow();
		expect(runs.list(owner)).toEqual([]);
		expect(start).not.toHaveBeenCalled();
		await runs.close();
	});
});
