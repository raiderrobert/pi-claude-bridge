import type { AssistantMessageEventStream, Model, Context, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { Config } from "./config.js";
import type { LongContextSettings } from "./models.js";
import { globalConfigPath, loadConfig, pickerModels } from "./catalog.js";

const providerId = "claude-bridge";
const g = globalThis as Record<symbol, any>;
const activeStream = Symbol.for("claude-bridge:activeStreamSimple");
const lifecycle = Symbol.for("claude-bridge:lifecycle");
export const sessions: {
	cwds: Map<string, string>;
	summaries: WeakMap<AbortSignal, string>;
	forks: Map<string, string>;
	inherit?: typeof import("./session-registry.js").inheritSessionState;
	rewrite?: typeof import("./session-registry.js").sponsorMarkRebuildForSession;
} = g[lifecycle] ??= {
	cwds: g[Symbol.for("claude-bridge:sessionCwds")] ??= new Map(),
	summaries: g[Symbol.for("claude-bridge:summarySessions")] ??= new WeakMap(),
	forks: new Map(),
};

export function lazy<T>(load: () => Promise<T>): () => Promise<T> {
	let pending: Promise<T> | undefined;
	return () => pending ??= load().catch((error) => {
		pending = undefined;
		throw error;
	});
}

export async function abortable<T>(loading: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return loading;
	let onAbort: () => void;
	const aborted = new Promise<never>((_, reject) => {
		onAbort = () => reject(signal.reason);
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	});
	try { return await Promise.race([loading, aborted]); }
	finally { signal.removeEventListener("abort", onAbort!); }
}

let askClaudeWarningShown = false;

export function resetAskClaudeWarning() {
	askClaudeWarningShown = false;
}

type Runtime = typeof import("./index.js").runtime;

export function createExtension(source: Runtime | (() => Promise<Runtime>)) {
	let runtime = typeof source === "function" ? undefined : source;
	let providerSettings: Config["provider"];
	let longContextSettings: LongContextSettings;
	let ui: ExtensionUIContext | undefined;
	const pending = new Map<object, string | undefined>();
	const rewrites = new Map<string, string>();
	function onRewrite(sessionId: string, event: string) {
		if (!runtime) rewrites.set(sessionId, event);
		sessions.rewrite?.(sessionId, event);
	}
	const load = lazy(async () => {
		if (typeof source !== "function") return source;
		const loaded = await source();
		loaded.configure(providerSettings, longContextSettings);
		registerDirect(loaded.registerApiProvider);
		if (ui) loaded.setUI(ui);
		for (const [sessionId, event] of rewrites) loaded.markRebuildForSession(sessionId, event);
		rewrites.clear();
		return runtime = loaded;
	});

	function route(name: "streamClaudeAgentSdk" | "streamDirectCall") {
		return (model: Model<any>, context: Context, options?: SimpleStreamOptions) => {
			if (runtime) return runtime[name](model, context, options);
			const token = {};
			pending.set(token, options?.sessionId);
			const ready = (async () => {
				try {
					options?.signal?.throwIfAborted();
					const loaded = await abortable(load(), options?.signal);
					options?.signal?.throwIfAborted();
					if (!pending.has(token)) throw new Error("Session closed");
					return loaded[name](model, context, options);
				} catch (error) {
					const reason: "aborted" | "error" = options?.signal?.aborted || !pending.has(token) ? "aborted" : "error";
					const message = error instanceof Error ? error.message : String(error);
					const { newAssistantOutput } = await import("./output.js");
					const output = newAssistantOutput(model, "", reason, message);
					return {
						async result() { return output; },
						async *[Symbol.asyncIterator]() { yield { type: "error" as const, reason, error: output }; },
					};
				} finally {
					pending.delete(token);
				}
			})();
			const stream: Pick<AssistantMessageEventStream, "result" | typeof Symbol.asyncIterator> = {
				async result() { return (await ready).result(); },
				async *[Symbol.asyncIterator]() { yield* await ready; },
			};
			return stream as AssistantMessageEventStream;
		};
	}

	const streamClaudeAgentSdk = route("streamClaudeAgentSdk");
	const streamDirectCall = route("streamDirectCall");

	function registerDirect(register: Runtime["registerApiProvider"]) {
		register({ api: providerId, stream: streamDirectCall, streamSimple: streamDirectCall });
	}

	async function selectBridge() {
		registerDirect(runtime?.registerApiProvider ?? (await import("@earendil-works/pi-ai/compat")).registerApiProvider);
	}

	return function activate(pi: ExtensionAPI) {
		const config = loadConfig();
		providerSettings = config.provider ?? {};
		const { plan = "pro", longContextExtraUsage = false, forceTwoHundredK } = providerSettings;
		longContextSettings = {
			plan, longContextExtraUsage,
			forceTwoHundredK: Array.isArray(forceTwoHundredK) ? forceTwoHundredK.filter((id) => typeof id === "string") : undefined,
		};
		runtime?.configure(providerSettings, longContextSettings);

		function clearSession() {
			if (g[activeStream] === streamClaudeAgentSdk) delete g[activeStream];
		}

		pi.on("session_start", (event, ctx) => {
			if (ctx.ui && ctx.hasUI !== false) {
				ui = ctx.ui;
				runtime?.setUI(ui);
			}
			const id = ctx.sessionManager.getSessionId();
			sessions.cwds.set(id, ctx.cwd);
			if (["new", "resume", "fork"].includes(event.reason)) clearSession();
			if (event.reason === "fork" && event.previousSessionFile) {
				if (sessions.inherit) sessions.inherit(event.previousSessionFile, id);
				else sessions.forks.set(id, event.previousSessionFile);
			}
			if (config.askClaude?.enabled === true && !askClaudeWarningShown) {
				askClaudeWarningShown = true;
				if (!pi.getAllTools?.().some((tool) => tool.name === "AskClaude")) {
					ctx.ui?.notify?.(`claude-bridge: AskClaude is now a separate package. Install it with \`pi install npm:pi-claude-bridge-askclaude\`, or remove "askClaude" from ${globalConfigPath()}.`, "warning");
				}
			}
			if (ctx.model?.provider === providerId) return selectBridge();
			return undefined;
		});
		pi.on("model_select", (event) => event.model.provider === providerId ? selectBridge() : undefined);

		pi.on("session_before_compact", (e, ctx) => { sessions.summaries.set(e.signal, ctx.sessionManager.getSessionId()); });
		pi.on("session_before_tree", (e, ctx) => { sessions.summaries.set(e.signal, ctx.sessionManager.getSessionId()); });
		pi.on("agent_start", (_, ctx) => runtime?.clearRejection(ctx.sessionManager.getSessionId()));
		pi.on("session_shutdown", (_, ctx) => {
			const id = ctx.sessionManager.getSessionId();
			sessions.cwds.delete(id);
			for (const [token, session] of pending) if (session === id) pending.delete(token);
			runtime?.closeSessionQueries(id);
			clearSession();
		});
		pi.on("session_compact", (event, ctx) =>
			onRewrite(ctx.sessionManager.getSessionId(), `session_compact:${event.reason}:willRetry=${event.willRetry}`));
		pi.on("session_tree", (_event, ctx) => onRewrite(ctx.sessionManager.getSessionId(), "session_tree"));
		pi.on("tool_call", (event, ctx) => {
			if (event.toolName === "bash" && event.input.timeout == null && ctx.model?.provider === providerId
				&& (event.input as { background?: unknown }).background !== true) {
				event.input.timeout = 120;
			}
		});

		const register = () => pi.registerProvider(providerId, {
			baseUrl: providerId,
			apiKey: "not-used",
			api: providerId,
			models: pickerModels(longContextSettings),
			streamSimple: streamClaudeAgentSdk,
		});
		if (!g[activeStream]) {
			g[activeStream] = streamClaudeAgentSdk;
			register();
		} else {
			pi.on("session_start", (_, ctx) => {
				if (!ctx.modelRegistry.getProvider(providerId)) register();
			});
		}
		if (runtime) registerDirect(runtime.registerApiProvider);
	};
}

export default createExtension(async () => (await import("./index.js")).runtime);
