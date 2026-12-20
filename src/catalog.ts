import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config.js";
import type { LongContextSettings } from "./models.js";

export function getAgentDir(): string {
	const dir = process.env.PI_CODING_AGENT_DIR;
	if (!dir) return join(homedir(), ".pi", "agent");
	if (dir === "~") return homedir();
	return dir.startsWith("~/") ? join(homedir(), dir.slice(2)) : dir;
}

export function globalConfigPath(): string {
	return join(getAgentDir(), "claude-bridge.json");
}

export function loadConfig(): Config {
	const path = globalConfigPath();
	let settings: Config = {};
	try {
		settings = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`claude-bridge: failed to parse ${path}: ${error}`);
	}
	const preset = settings.provider?.systemPromptPreset;
	if (preset != null && preset !== false && preset !== "claude_code") {
		throw new Error(`claude-bridge: provider.systemPromptPreset must be "claude_code" or unset (on), or false/null (off), got ${JSON.stringify(preset)}`);
	}
	const provider = { ...settings.provider };
	if (preset === undefined || preset === "claude_code") provider.systemPromptPreset = "claude_code";
	else delete provider.systemPromptPreset;
	return { askClaude: settings.askClaude, provider };
}

const extended = { xhigh: "xhigh", max: "max" };
const fable = { off: null, ...extended };
const current = { minimal: null, low: "low", medium: "medium", high: "high", ...extended };
const alwaysThinking = { off: null, ...current };

function model(id: string, name: string, thinkingLevelMap?: Record<string, string | null>, contextWindow = 200_000) {
	return {
		id: "claude-" + id,
		name: "Claude " + name,
		reasoning: true,
		input: ["text", "image"] as ("text" | "image")[],
		contextWindow,
		maxTokens: thinkingLevelMap ? 128_000 : 64_000,
		thinkingLevelMap,
	};
}

export const anthropicModels = [
	model("fable-5-2", "Fable 5.2", fable, 1_000_000),
	model("fable-5-1", "Fable 5.1", fable, 1_000_000),
	model("fable-5", "Fable 5", fable, 1_000_000),
	model("opus-5-5", "Opus 5.5", alwaysThinking, 1_000_000),
	model("opus-5", "Opus 5", extended, 1_000_000),
	model("opus-4-8", "Opus 4.8", extended, 1_000_000),
	model("opus-4-7", "Opus 4.7", extended, 1_000_000),
	model("opus-4-6", "Opus 4.6", { max: "max" }, 1_000_000),
	model("opus-4-5", "Opus 4.5 (latest)"),
	model("sonnet-5-5", "Sonnet 5.5", alwaysThinking, 1_000_000),
	model("sonnet-5", "Sonnet 5", extended, 1_000_000),
	model("sonnet-4-6", "Sonnet 4.6", { max: "max" }, 1_000_000),
	model("sonnet-4-5", "Sonnet 4.5 (latest)"),
	model("haiku-5-5", "Haiku 5.5", current, 1_000_000),
	model("haiku-4-5", "Haiku 4.5 (latest)"),
];

const gated = ["5-2", "5-1"].map((version) => model("mythos-" + version, "Mythos " + version.replace("-", "."), fable, 1_000_000));
const models = [...anthropicModels, ...gated];

export function contextWindow(id: string, settings: LongContextSettings) {
	if (settings.forceTwoHundredK?.includes(id)) return 200_000;
	if (id === "claude-opus-4-6" && settings.plan === "max") return 1_000_000;
	if (id === "claude-opus-4-6" || id === "claude-sonnet-4-6") return settings.longContextExtraUsage ? 1_000_000 : 200_000;
	return models.find((m) => m.id === id)?.contextWindow ?? 200_000;
}

export function pickerModels(settings: LongContextSettings) {
	return models.map((m) => {
		const window = contextWindow(m.id, settings);
		return {
			...m,
			name: window === 1_000_000 ? m.name + " 1M" : m.name,
			contextWindow: window,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
	});
}
