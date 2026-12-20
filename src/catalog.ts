const extended = { xhigh: "xhigh", max: "max" };
const fable = { off: null, ...extended };
const current = { minimal: null, low: "low", medium: "medium", high: "high", ...extended };
const alwaysThinking = { off: null, ...current };

function model(id: string, name: string, thinkingLevelMap?: Record<string, string | null>) {
	return {
		id: "claude-" + id,
		name: "Claude " + name,
		reasoning: true,
		input: ["text", "image"],
		contextWindow: thinkingLevelMap ? 1_000_000 : 200_000,
		maxTokens: thinkingLevelMap ? 128_000 : 64_000,
		thinkingLevelMap,
	};
}

export const anthropicModels = [
	model("fable-5-2", "Fable 5.2", fable),
	model("fable-5-1", "Fable 5.1", fable),
	model("fable-5", "Fable 5", fable),
	model("opus-5-5", "Opus 5.5", alwaysThinking),
	model("opus-5", "Opus 5", extended),
	model("opus-4-8", "Opus 4.8", extended),
	model("opus-4-7", "Opus 4.7", extended),
	model("opus-4-6", "Opus 4.6", { max: "max" }),
	model("opus-4-5", "Opus 4.5 (latest)"),
	model("sonnet-5-5", "Sonnet 5.5", alwaysThinking),
	model("sonnet-5", "Sonnet 5", extended),
	model("sonnet-4-6", "Sonnet 4.6", { max: "max" }),
	model("sonnet-4-5", "Sonnet 4.5 (latest)"),
	model("haiku-5-5", "Haiku 5.5", current),
	model("haiku-4-5", "Haiku 4.5 (latest)"),
];
