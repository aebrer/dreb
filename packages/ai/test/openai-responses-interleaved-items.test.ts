import { describe, expect, it } from "vitest";
import { processResponsesStream } from "../src/providers/openai-responses-shared.js";
import type { AssistantMessage, Model } from "../src/types.js";
import { createAssistantMessageEventStream } from "../src/utils/event-stream.js";

const model: Model<"openai-responses"> = {
	id: "bridge-model",
	name: "bridge-model",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://example.invalid/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32768,
	maxTokens: 4096,
};

function emptyOutput(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-responses",
		provider: "openai",
		model: "bridge-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

async function* events(list: unknown[]) {
	for (const e of list) yield e as any;
}

describe("openai-responses stream with a reasoning item inside an open message", () => {
	it("keeps the answer when the message completes after the reasoning item", async () => {
		const message = { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] };
		const reasoning = { type: "reasoning", id: "rs_1", summary: [] };
		const output = emptyOutput();
		await processResponsesStream(
			events([
				{ type: "response.created", response: { id: "resp_1" } },
				{ type: "response.output_item.added", output_index: 0, item: message },
				{
					type: "response.content_part.added",
					item_id: "msg_1",
					output_index: 0,
					content_index: 0,
					part: { type: "output_text", text: "", annotations: [] },
				},
				{ type: "response.output_item.added", output_index: 0, item: reasoning },
				{
					type: "response.reasoning_summary_part.added",
					item_id: "rs_1",
					output_index: 0,
					summary_index: 0,
					part: { type: "summary_text", text: "" },
				},
				{
					type: "response.reasoning_summary_text.delta",
					item_id: "rs_1",
					output_index: 0,
					summary_index: 0,
					delta: "17*23",
				},
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { ...reasoning, summary: [{ type: "summary_text", text: "17*23" }] },
				},
				{ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "391" },
				{ type: "response.output_text.done", item_id: "msg_1", output_index: 0, content_index: 0, text: "391" },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: {
						...message,
						status: "completed",
						content: [{ type: "output_text", text: "391", annotations: [] }],
					},
				},
				{ type: "response.completed", response: { id: "resp_1", status: "completed" } },
			]),
			output,
			createAssistantMessageEventStream(),
			model,
		);

		const text = output.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text);
		const thinking = output.content
			.filter((b) => b.type === "thinking")
			.map((b) => (b as { thinking: string }).thinking);
		expect(text).toEqual(["391"]);
		expect(thinking).toEqual(["17*23"]);
		expect(output.stopReason).toBe("stop");
	});

	it("still routes message events positionally when the item id is unknown", async () => {
		const message = { type: "message", id: "msg_2", role: "assistant", status: "in_progress", content: [] };
		const output = emptyOutput();
		await processResponsesStream(
			events([
				{ type: "response.output_item.added", output_index: 0, item: message },
				{
					type: "response.content_part.added",
					item_id: "other",
					output_index: 0,
					content_index: 0,
					part: { type: "output_text", text: "", annotations: [] },
				},
				{ type: "response.output_text.delta", item_id: "other", output_index: 0, content_index: 0, delta: "hi" },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: {
						...message,
						status: "completed",
						content: [{ type: "output_text", text: "hi", annotations: [] }],
					},
				},
				{ type: "response.completed", response: { id: "resp_2", status: "completed" } },
			]),
			output,
			createAssistantMessageEventStream(),
			model,
		);
		expect(output.content).toMatchObject([{ type: "text", text: "hi" }]);
	});
});
