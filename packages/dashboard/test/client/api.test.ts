// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	api,
	connectEvents,
	dashboardImageUrl,
	type EventConnectionStatus,
	type EventSourceLike,
	type EventStreamDependencies,
} from "../../src/client/api.js";

class FakeVisibility {
	visibilityState: DocumentVisibilityState = "visible";
	private readonly listeners = new Set<() => void>();
	addEventListener(_type: string, listener: EventListenerOrEventListenerObject): void {
		this.listeners.add(listener as () => void);
	}
	removeEventListener(_type: string, listener: EventListenerOrEventListenerObject): void {
		this.listeners.delete(listener as () => void);
	}
	emit(): void {
		for (const listener of this.listeners) listener();
	}
}

class FakeEventSource implements EventSourceLike {
	static instances: FakeEventSource[] = [];
	readyState = 0;
	onopen: ((event: Event) => void) | null = null;
	onmessage: ((event: MessageEvent<string>) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	readonly listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();
	closed = false;
	constructor(readonly url: string) {
		FakeEventSource.instances.push(this);
	}
	addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}
	removeEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
		this.listeners.set(
			type,
			(this.listeners.get(type) ?? []).filter((candidate) => candidate !== listener),
		);
	}
	close(): void {
		this.closed = true;
		this.readyState = 2;
	}
	open(): void {
		this.readyState = 1;
		this.onopen?.(new Event("open"));
	}
	error(): void {
		this.onerror?.(new Event("error"));
	}
	message(data: unknown): void {
		this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent<string>);
	}
	named(type: string, data = "{}"): void {
		for (const listener of this.listeners.get(type) ?? []) listener({ data } as MessageEvent<string>);
	}
}

function envelope(seq: number) {
	return { seq, key: "runtime", event: { type: "agent_start" } };
}

function setup(overrides: Partial<EventStreamDependencies> = {}) {
	FakeEventSource.instances = [];
	let now = 0;
	const statuses: EventConnectionStatus[] = [];
	const onEnvelope = vi.fn();
	const onAuthStatus = vi.fn();
	const recovery = vi.fn();
	const deps: EventStreamDependencies = {
		EventSource: FakeEventSource,
		now: () => now,
		random: () => 0.5,
		status: vi.fn().mockResolvedValue({ mode: "local", needsPairing: false }),
		baseDelayMs: 100,
		maxDelayMs: 400,
		watchdogMs: 30_000,
		...overrides,
	};
	const disconnect = connectEvents(
		{ onEnvelope, onAuthStatus, onRecovery: recovery, onStatusChange: (status) => statuses.push(status) },
		deps,
	);
	return {
		statuses,
		onEnvelope,
		onAuthStatus,
		recovery,
		disconnect,
		source: () => FakeEventSource.instances.at(-1)!,
		setNow: (value: number) => {
			now = value;
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("dashboardImageUrl", () => {
	it("builds encoded same-origin parent and subagent URLs only for validated IDs", () => {
		const id = "a".repeat(64);
		expect(dashboardImageUrl("runtime one", id, "preview")).toBe(`/api/runtimes/runtime%20one/images/${id}/preview`);
		expect(dashboardImageUrl("runtime", id, "original", "agent/one")).toBe(
			`/api/runtimes/runtime/subagents/agent%2Fone/images/${id}/original`,
		);
		expect(dashboardImageUrl("runtime", "../bad", "preview")).toBeUndefined();
	});
});

describe("automation transport", () => {
	it("reads inventory and saved transcripts, and POSTs an empty object to stop a run", async () => {
		const fetchMock = vi.fn(async () => Response.json({}));
		vi.stubGlobal("fetch", fetchMock);
		const signal = new AbortController().signal;
		await api.automations(signal);
		await api.automationTranscript("run/one", "guard-0", signal);
		await api.stopAutomation("run/one");
		expect(fetchMock.mock.calls).toEqual([
			["/api/automations", { signal }],
			["/api/automations/run%2Fone/transcripts/guard-0", { signal }],
			[
				"/api/automations/run%2Fone/stop",
				{ method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
			],
		]);
	});

	it("creates setups with a project path and optional prompt, and manages saved setups by encoded id", async () => {
		const fetchMock = vi.fn(async () => Response.json({}));
		vi.stubGlobal("fetch", fetchMock);
		const cwd = "/projects/one space";
		const firstPrompt = "Draft a release plan";
		const name = "Release setup";
		const json = (method: string, body: object) => ({
			method,
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});

		await api.setupAutomation(cwd, firstPrompt);
		await api.setupAutomation(cwd);
		await api.resumeInventorySetup("setup/one", cwd);
		await api.renameInventorySetup("setup/one", name);
		await api.deleteInventorySetup("setup/one");

		expect(fetchMock.mock.calls).toEqual([
			["/api/automations/setup", json("POST", { cwd, firstPrompt })],
			["/api/automations/setup", json("POST", { cwd })],
			["/api/automations/setup/setup%2Fone/open", json("POST", { cwd })],
			["/api/automations/setup/setup%2Fone", json("PATCH", { name })],
			["/api/automations/setup/setup%2Fone", { method: "DELETE" }],
		]);
	});
});

describe("subagent stop transport", () => {
	it("POSTs to the selected subagent's encoded abort route and surfaces server errors", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }))
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ error: 'Background agent "agent/one" is no longer running.' }), {
					status: 502,
					headers: { "content-type": "application/json" },
				}),
			);
		vi.stubGlobal("fetch", fetchMock);

		await api.abortSubagent("runtime", "agent/one");
		expect(fetchMock).toHaveBeenCalledWith("/api/runtimes/runtime/subagents/agent%2Fone/abort", { method: "POST" });

		await expect(api.abortSubagent("runtime", "agent/one")).rejects.toThrow("is no longer running");
	});
});

describe("past-session rename transport", () => {
	const ok = (body: unknown) =>
		new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

	it("POSTs path and name to the rename route and surfaces server errors", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(ok({ name: "New" }))
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ error: "Session file does not exist: /s/x.jsonl" }), {
					status: 400,
					headers: { "content-type": "application/json" },
				}),
			);
		vi.stubGlobal("fetch", fetchMock);

		await expect(api.renameDiskSession("/s/x.jsonl", "New")).resolves.toEqual({ name: "New" });
		expect(fetchMock).toHaveBeenCalledWith("/api/sessions/rename", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: "/s/x.jsonl", name: "New" }),
		});
		await expect(api.renameDiskSession("/s/x.jsonl", "New")).rejects.toThrow("Session file does not exist");
	});

	it("POSTs the path to the title route with the caller's abort signal", async () => {
		const fetchMock = vi.fn().mockResolvedValueOnce(ok({ title: "Generated" }));
		vi.stubGlobal("fetch", fetchMock);
		const controller = new AbortController();

		await expect(api.generateSessionTitle("/s/x.jsonl", controller.signal)).resolves.toEqual({ title: "Generated" });
		expect(fetchMock).toHaveBeenCalledWith("/api/sessions/title", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: "/s/x.jsonl" }),
			signal: controller.signal,
		});
	});
});

describe("settings project context transport", () => {
	it("encodes cwd for settings reads and writes while preserving global URLs", async () => {
		const fetchMock = vi.fn().mockImplementation(
			async () =>
				new Response("{}", {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		);
		vi.stubGlobal("fetch", fetchMock);
		const cwd = "/projects/one space?branch=a&mode=b#scope";
		const encoded = "%2Fprojects%2Fone%20space%3Fbranch%3Da%26mode%3Db%23scope";

		await api.settings(cwd);
		await api.settingsModels(cwd);
		await api.saveSettings({ enabledModels: ["openai/gpt"] }, cwd);
		await api.settings();
		await api.settingsModels();
		await api.saveSettings({ enabledModels: null });

		expect(fetchMock.mock.calls).toEqual([
			[`/api/settings?cwd=${encoded}`, undefined],
			[`/api/settings/models?cwd=${encoded}`, undefined],
			[
				`/api/settings?cwd=${encoded}`,
				{
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ enabledModels: ["openai/gpt"] }),
				},
			],
			["/api/settings", undefined],
			["/api/settings/models", undefined],
			[
				"/api/settings",
				{
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ enabledModels: null }),
				},
			],
		]);
	});
});

describe("connectEvents lifecycle", () => {
	it("applies before advancing the cursor and preserves it across a guarded retry", async () => {
		vi.useFakeTimers();
		const applied: number[] = [];
		const result = setup();
		const first = result.source();
		first.open();
		result.onEnvelope.mockImplementation((item) => applied.push(item.seq));
		first.message(envelope(7));
		expect(applied).toEqual([7]);
		first.error();
		expect(first.closed).toBe(true); // suppress EventSource's native retry
		expect(result.statuses.at(-1)?.state).toBe("disconnected");
		await Promise.resolve();
		await vi.advanceTimersByTimeAsync(100);
		expect(result.source().url).toBe("/api/events?lastEventId=7");
		expect(result.statuses.at(-1)?.state).toBe("connecting");
		result.disconnect();
	});

	it("closes and resumes from the last applied cursor after a numeric sequence gap", async () => {
		vi.useFakeTimers();
		const applied: number[] = [];
		const result = setup();
		const first = result.source();
		result.onEnvelope.mockImplementation((item) => applied.push(item.seq));
		first.open();
		first.message(envelope(1));
		first.message(envelope(3));
		expect(first.closed).toBe(true);
		expect(result.recovery).toHaveBeenCalledWith("protocol");
		expect(applied).toEqual([1]);
		await vi.advanceTimersByTimeAsync(100);
		expect(result.source().url).toBe("/api/events?lastEventId=1");
		result.disconnect();
	});

	it("accepts a resync barrier across an evicted range or server sequence reset", () => {
		const applied: number[] = [];
		const result = setup();
		result.onEnvelope.mockImplementation((item) => applied.push(item.seq));
		result.source().open();
		result.source().message(envelope(7));
		result.source().message({ seq: 500, key: "", event: { type: "dashboard_resync", reason: "buffer_gap" } });
		result.source().message({ seq: 1, key: "", event: { type: "dashboard_resync", reason: "empty_buffer" } });
		result.source().message(envelope(2));
		expect(applied).toEqual([7, 500, 1, 2]);
		expect(result.recovery).not.toHaveBeenCalled();
		result.disconnect();
	});

	it("uses capped jittered backoff, resets only after a healthy interval, and owns one retry", async () => {
		vi.useFakeTimers();
		const result = setup({ random: () => 1, healthyResetMs: 1_000 });
		result.source().error();
		await Promise.resolve();
		expect(result.statuses.at(-1)).toMatchObject({ state: "retrying", attempt: 1, retryDelayMs: 125 });
		result.source().error(); // stale/closed callback cannot create a second timer
		await vi.advanceTimersByTimeAsync(125);
		const second = result.source();
		second.open();
		expect(result.statuses.at(-1)).toMatchObject({ state: "connected", attempt: 1 });
		second.error(); // a brief open must not reset backoff
		await Promise.resolve();
		expect(result.statuses.at(-1)).toMatchObject({ state: "retrying", attempt: 2, retryDelayMs: 250 });
		await vi.advanceTimersByTimeAsync(250);
		const third = result.source();
		third.open();
		result.setNow(1_000);
		third.named("heartbeat");
		expect(result.statuses.at(-1)).toMatchObject({ state: "connected", attempt: 0 });
		result.disconnect();
	});

	it("keeps actual jittered delays within the configured cap", async () => {
		vi.useFakeTimers();
		const result = setup({ random: () => 1, maxDelayMs: 400 });
		result.source().error();
		await Promise.resolve();
		await vi.advanceTimersByTimeAsync(125);
		result.source().error();
		await Promise.resolve();
		await vi.advanceTimersByTimeAsync(250);
		result.source().error();
		await Promise.resolve();
		expect(result.statuses.at(-1)).toMatchObject({ state: "retrying", attempt: 3, retryDelayMs: 400 });
		result.disconnect();

		const lower = setup({ random: () => 0, maxDelayMs: 400 });
		lower.source().error();
		await Promise.resolve();
		await vi.advanceTimersByTimeAsync(75);
		lower.source().error();
		await Promise.resolve();
		await vi.advanceTimersByTimeAsync(150);
		lower.source().error();
		await Promise.resolve();
		expect(lower.statuses.at(-1)).toMatchObject({ state: "retrying", attempt: 3, retryDelayMs: 300 });
		lower.disconnect();
	});

	it("times out a hung watchdog validation into a bounded retry", async () => {
		vi.useFakeTimers();
		let signal: AbortSignal | undefined;
		const status = vi.fn((candidateSignal?: AbortSignal) => {
			signal = candidateSignal;
			return new Promise<never>(() => {});
		});
		const result = setup({ status, watchdogMs: 10, statusTimeoutMs: 50 });
		const first = result.source();
		first.open();
		result.setNow(11);
		await vi.advanceTimersByTimeAsync(10);
		expect(first.closed).toBe(true);
		expect(result.recovery).toHaveBeenCalledWith("watchdog");
		expect(status).toHaveBeenCalledOnce();
		expect(signal?.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(50);
		expect(signal?.aborted).toBe(true);
		expect(result.statuses.at(-1)).toMatchObject({ state: "retrying", attempt: 1, retryDelayMs: 100 });
		await vi.advanceTimersByTimeAsync(100);
		expect(FakeEventSource.instances).toHaveLength(2);
		result.disconnect();
	});

	it("times out a hung transport validation into the same capped retry", async () => {
		vi.useFakeTimers();
		let signal: AbortSignal | undefined;
		const status = vi.fn((candidateSignal?: AbortSignal) => {
			signal = candidateSignal;
			return new Promise<never>(() => {});
		});
		const result = setup({ status, statusTimeoutMs: 50 });
		result.source().error();
		expect(status).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(50);
		expect(signal?.aborted).toBe(true);
		expect(result.statuses.at(-1)).toMatchObject({ state: "retrying", attempt: 1, retryDelayMs: 100 });
		await vi.advanceTimersByTimeAsync(100);
		expect(FakeEventSource.instances).toHaveLength(2);
		result.disconnect();
	});

	it("aborts in-flight validation during cleanup and ignores its stale completion", async () => {
		vi.useFakeTimers();
		let signal: AbortSignal | undefined;
		let resolveStatus: (() => void) | undefined;
		const status = vi.fn((candidateSignal?: AbortSignal) => {
			signal = candidateSignal;
			return new Promise<void>((resolve) => {
				resolveStatus = resolve;
			});
		});
		const result = setup({ status, statusTimeoutMs: 50 });
		const first = result.source();
		first.error();
		await Promise.resolve();
		expect(status).toHaveBeenCalledOnce();
		expect(signal?.aborted).toBe(false);
		result.disconnect();
		expect(signal?.aborted).toBe(true);
		resolveStatus?.();
		await Promise.resolve();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(FakeEventSource.instances).toHaveLength(1);
		expect(result.statuses.at(-1)?.state).toBe("disconnected");
	});

	it("validates immediately when returning to the foreground and removes its visibility listener", async () => {
		const visibility = new FakeVisibility();
		const status = vi.fn().mockResolvedValue({ mode: "local" });
		const result = setup({ visibility, status });
		result.source().open();
		visibility.visibilityState = "hidden";
		visibility.emit();
		visibility.visibilityState = "visible";
		visibility.emit();
		await Promise.resolve();
		expect(status).toHaveBeenCalledTimes(1);
		result.disconnect();
		visibility.emit();
		expect(status).toHaveBeenCalledTimes(1);
	});

	it("treats malformed envelopes and reducer failures as loud full recovery without cursor advancement", async () => {
		vi.useFakeTimers();
		const result = setup();
		result.source().open();
		result.source().message({ seq: "bad" });
		expect(result.recovery).toHaveBeenCalledWith("protocol");
		expect(result.statuses.some((status) => status.state === "resyncing")).toBe(true);
		const second = setup();
		second.onEnvelope.mockImplementation(() => {
			throw new Error("reducer failed");
		});
		second.source().open();
		second.source().message(envelope(1));
		expect(second.recovery).toHaveBeenCalledWith("handler");
		await vi.advanceTimersByTimeAsync(100);
		expect(second.source().url).toBe("/api/events");
		second.disconnect();
		result.disconnect();
	});

	it("ignores stale source callbacks and removes every named listener on close", async () => {
		vi.useFakeTimers();
		const result = setup();
		const first = result.source();
		const staleError = first.onerror!;
		first.error();
		await Promise.resolve();
		staleError(new Event("error"));
		await vi.advanceTimersByTimeAsync(100);
		expect(FakeEventSource.instances).toHaveLength(2);
		result.disconnect();
		expect(first.listeners.get("heartbeat")).toEqual([]);
		expect(first.listeners.get("connection")).toEqual([]);
	});

	it("treats a foreground 403 as auth_failed without scheduling another retry", async () => {
		vi.useFakeTimers();
		const visibility = new FakeVisibility();
		const status = vi.fn().mockRejectedValue(Object.assign(new Error("denied"), { status: 403 }));
		const result = setup({ visibility, status });
		result.source().open();
		visibility.visibilityState = "hidden";
		visibility.emit();
		visibility.visibilityState = "visible";
		visibility.emit();
		await Promise.resolve();
		await Promise.resolve();
		expect(result.statuses.at(-1)?.state).toBe("auth_failed");
		await vi.advanceTimersByTimeAsync(30_000);
		expect(FakeEventSource.instances).toHaveLength(1);
		result.disconnect();
	});

	it("propagates successful foreground and reconnect auth status to the shared handler", async () => {
		vi.useFakeTimers();
		const visibility = new FakeVisibility();
		const authStatus = {
			mode: "remote" as const,
			needsPairing: false,
			identity: "alice@example.com",
			pairingExpiryWarning: { expiresAt: "2030-07-01T00:00:00.000Z" },
		};
		const status = vi.fn().mockResolvedValue(authStatus);
		const result = setup({ visibility, status });
		result.source().open();

		visibility.visibilityState = "hidden";
		visibility.emit();
		visibility.visibilityState = "visible";
		visibility.emit();
		await Promise.resolve();
		await Promise.resolve();
		expect(result.onAuthStatus).toHaveBeenCalledWith(authStatus);

		result.source().error();
		await Promise.resolve();
		await Promise.resolve();
		expect(result.onAuthStatus).toHaveBeenCalledTimes(2);
		result.disconnect();
	});

	it("reports terminal diagnostics for the old connection and measures event rate from connection start", async () => {
		vi.useFakeTimers();
		const diagnostic = vi.fn();
		const result = setup({ diagnostic });
		const first = result.source();
		first.open();
		first.named("connection", JSON.stringify({ connectionId: "old" }));
		first.message(envelope(1));
		result.setNow(60_000);
		first.named("heartbeat");
		first.error();
		await Promise.resolve();
		const terminal = diagnostic.mock.calls
			.map(([summary]) => summary)
			.find((summary) => summary.state === "disconnected");
		expect(terminal).toMatchObject({ connectionId: "old", eventRatePerMinute: 1 });
		await vi.advanceTimersByTimeAsync(100);
		const second = result.source();
		second.open();
		second.named("connection", JSON.stringify({ connectionId: "new" }));
		await Promise.resolve();
		expect(diagnostic).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: "new", state: "connected" }));
		result.disconnect();
	});

	it("uses named heartbeat liveness, foreground watchdog recovery, auth denial, and cleanup", async () => {
		vi.useFakeTimers();
		const status = vi.fn().mockRejectedValue(Object.assign(new Error("denied"), { status: 403 }));
		const result = setup({ status });
		const source = result.source();
		source.open();
		result.setNow(29_999);
		source.named("heartbeat");
		result.setNow(59_000);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(result.recovery).not.toHaveBeenCalled();
		result.setNow(90_000);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(result.recovery).toHaveBeenCalledWith("watchdog");
		// Transport error verifies /api/auth and stops retrying on a real denial.
		await vi.advanceTimersByTimeAsync(100);
		result.source().error();
		await Promise.resolve();
		await Promise.resolve();
		expect(status).toHaveBeenCalled();
		expect(result.statuses.at(-1)?.state).toBe("auth_failed");
		result.disconnect();
		expect(source.closed).toBe(true);
	});
});
