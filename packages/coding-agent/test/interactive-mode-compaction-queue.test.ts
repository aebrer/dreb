import { describe, expect, it, vi } from "vitest";
import { promptDispatchCallback } from "../src/core/agent-session.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";

function makeMode() {
	const mode = Object.create(InteractiveMode.prototype) as any;
	const editor = {
		text: "",
		addToHistory: vi.fn(),
		setText: vi.fn(function (this: { text: string }, text: string) {
			this.text = text;
		}),
		getText: vi.fn(function (this: { text: string }) {
			return this.text;
		}),
	};
	Object.assign(mode, {
		session: {
			isAutoCompactionInProgress: false,
			extensionRunner: { getCommand: vi.fn(() => ({})) },
			prompt: vi.fn().mockResolvedValue(undefined),
			steer: vi.fn().mockResolvedValue(undefined),
			followUp: vi.fn().mockResolvedValue(undefined),
			clearQueue: vi.fn(),
		},
		compactionQueuedMessages: [],
		compactionFlushPromise: undefined,
		compactionInputSequence: 0,
		compactionRestoreQueue: [],
		compactionRestoreScheduled: false,
		compactionRestoreGeneration: 0,
		editor,
		updatePendingMessagesDisplay: vi.fn(),
		showError: vi.fn(),
		showStatus: vi.fn(),
	});
	return { mode, editor };
}

function deferred() {
	let resolve!: () => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<void>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
}

describe("interactive compaction input handoff", () => {
	it("reserves interactive input in the session instead of a second queue", () => {
		const { mode } = makeMode();
		mode.session.isAutoCompactionInProgress = true;

		mode.queueCompactionMessage("interactive message", "steer");

		expect(mode.session.prompt).toHaveBeenCalledWith("interactive message", {
			[promptDispatchCallback]: expect.any(Function),
		});
		expect(mode.session.steer).not.toHaveBeenCalled();
		expect(mode.compactionQueuedMessages).toEqual([]);
	});

	it("reserves follow-up input with its delivery option", () => {
		const { mode } = makeMode();
		mode.session.isAutoCompactionInProgress = true;

		mode.queueCompactionMessage("interactive follow-up", "followUp");

		expect(mode.session.prompt).toHaveBeenCalledWith("interactive follow-up", {
			streamingBehavior: "followUp",
			[promptDispatchCallback]: expect.any(Function),
		});
		expect(mode.session.followUp).not.toHaveBeenCalled();
		expect(mode.compactionQueuedMessages).toEqual([]);
	});

	it("restores the first prompt and later messages after a pre-handoff failure", async () => {
		const { mode, editor } = makeMode();
		mode.session.prompt.mockRejectedValueOnce(new Error("credentials failed"));
		mode.compactionQueuedMessages = [
			{ text: "first prompt", mode: "steer" },
			{ text: "later message", mode: "steer" },
		];

		await mode.flushCompactionQueue();

		expect(mode.session.prompt).toHaveBeenCalledTimes(1);
		expect(mode.session.steer).not.toHaveBeenCalled();
		expect(editor.text).toBe("first prompt\n\nlater message");
		expect(mode.showError).toHaveBeenCalledWith(expect.stringContaining("credentials failed"));
	});

	it("does not restore a prompt after agent handoff fails", async () => {
		const { mode, editor } = makeMode();
		mode.session.prompt.mockImplementation((_text: string, options: any) => {
			options?.[promptDispatchCallback]?.();
			return Promise.reject(new Error("run failed"));
		});
		mode.compactionQueuedMessages = [
			{ text: "first prompt", mode: "steer" },
			{ text: "later message", mode: "steer" },
		];

		await mode.flushCompactionQueue();
		await Promise.resolve();

		expect(editor.text).toBe("");
		expect(mode.session.steer).toHaveBeenCalledWith("later message");
		expect(mode.showError).toHaveBeenCalledWith(expect.stringContaining("run failed"));
	});

	it("restores only undispatched messages after a partial flush failure", async () => {
		const { mode, editor } = makeMode();
		mode.session.prompt
			.mockResolvedValueOnce(undefined) // executed pre-command
			.mockResolvedValueOnce(undefined) // first prompt, already handed off
			.mockRejectedValueOnce(new Error("command failed"));
		mode.compactionQueuedMessages = [
			{ text: "/ok", mode: "steer" },
			{ text: "first prompt", mode: "steer" },
			{ text: "/bad", mode: "steer" },
			{ text: "last message", mode: "steer" },
		];

		await mode.flushCompactionQueue();

		expect(mode.session.prompt.mock.calls.map((call: unknown[]) => call[0])).toEqual(["/ok", "first prompt", "/bad"]);
		expect(mode.session.clearQueue).not.toHaveBeenCalled();
		expect(mode.compactionQueuedMessages).toEqual([]);
		expect(editor.text).toBe("/bad\n\nlast message");
		expect(mode.showError).toHaveBeenCalledWith(expect.stringContaining("command failed"));
	});

	it("restores the first prompt when an unrelated run starts before a pre-dispatch failure", async () => {
		const { mode, editor } = makeMode();
		let agentListener: ((event: { type: string }) => void) | undefined;
		mode.session.agent = {
			subscribe: vi.fn((listener: (event: { type: string }) => void) => {
				agentListener = listener;
				return vi.fn();
			}),
		};
		const first = deferred();
		mode.session.prompt.mockReturnValue(first.promise);
		mode.compactionQueuedMessages = [
			{ text: "first prompt", mode: "steer" },
			{ text: "later message", mode: "steer" },
		];

		const flushing = mode.flushCompactionQueue();
		await Promise.resolve();
		agentListener?.({ type: "agent_start" });
		first.reject(new Error("credentials failed"));
		await flushing;

		expect(editor.text).toBe("first prompt\n\nlater message");
		expect(mode.session.steer).not.toHaveBeenCalled();
	});

	it("restores auto-compaction input in arrival order after pre-dispatch rejection", async () => {
		const { mode, editor } = makeMode();
		mode.session.isAutoCompactionInProgress = true;
		const first = deferred();
		const second = deferred();
		mode.session.prompt.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

		mode.queueCompactionMessage("first input", "steer");
		mode.queueCompactionMessage("second input", "followUp");
		first.reject(new Error("Auto-compaction cancelled"));
		second.reject(new Error("Auto-compaction cancelled"));
		await flushMicrotasks();

		expect(editor.text).toBe("first input\n\nsecond input");
	});

	it("does not restore auto-compaction input after its exact dispatch starts", async () => {
		const { mode, editor } = makeMode();
		mode.session.isAutoCompactionInProgress = true;
		mode.session.prompt.mockImplementation((_text: string, options: any) => {
			options?.[promptDispatchCallback]?.();
			return Promise.reject(new Error("run failed"));
		});

		mode.queueCompactionMessage("already dispatched", "steer");
		await flushMicrotasks();

		expect(editor.text).toBe("");
	});

	it("does not duplicate auto-compaction input restored by dequeue", async () => {
		const { mode, editor } = makeMode();
		mode.session.isAutoCompactionInProgress = true;
		mode.session.clearQueue.mockReturnValue({
			steering: ["foo"],
			followUp: [],
			steeringMessages: [],
			followUpMessages: [],
		});
		mode.session.agent = { clearAllQueues: vi.fn() };
		const delivery = deferred();
		mode.session.prompt.mockReturnValue(delivery.promise);

		mode.queueCompactionMessage("foo", "steer");
		mode.restoreQueuedMessagesToEditor();
		delivery.reject(new Error("Queued message cleared"));
		await flushMicrotasks();

		expect(editor.text).toBe("foo");
	});
});
