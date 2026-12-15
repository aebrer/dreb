/**
 * Dashboard CLI argument tests — `parseArgs` for the `--sse-debug` opt-in.
 * See `src/index.ts`. Per-frame `sse` `kind:"write"` logging is off by default
 * (frames/sec × clients buries the host log); the flag enables it. Other
 * surfaces (`--https`/`--cert`/`--key`) are covered in `tls.test.ts`.
 */

import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/index.js";

describe("dashboard CLI — parseArgs --sse-debug", () => {
	it("defaults to off (no per-frame SSE write logging)", () => {
		expect(parseArgs([]).sseDebug).toBe(false);
	});

	it("enables per-frame SSE write logging with --sse-debug", () => {
		expect(parseArgs(["--sse-debug"]).sseDebug).toBe(true);
	});

	it("combines with other flags", () => {
		const a = parseArgs(["--port", "9000", "--sse-debug"]);
		expect(a.sseDebug).toBe(true);
		expect(a.port).toBe(9000);
	});
});
