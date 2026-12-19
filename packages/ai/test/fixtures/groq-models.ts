import { getModels } from "../../src/models.js";
import type { Api, Model } from "../../src/types.js";

const PREFERRED = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];

/** Select a current Groq model for an opt-in provider test. */
export function getGroqTestModel(): Model<"openai-completions"> {
	const models: Model<Api>[] = getModels("groq");
	const candidates = models.filter(
		(model): model is Model<"openai-completions"> => model.api === "openai-completions",
	);
	const model =
		PREFERRED.map((id) => candidates.find((candidate) => candidate.id === id)).find(
			(candidate) => candidate !== undefined,
		) ?? candidates[0];
	if (!model) throw new Error("Expected a Groq OpenAI-completions model");
	return model;
}
