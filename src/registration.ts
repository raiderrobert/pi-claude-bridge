import type { AssistantMessageEventStream, Model, Context, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { anthropicModels } from "./catalog.js";
import { applyLongContext, buildModels, type LongContextSettings } from "./models.js";
import { globalConfigPath, loadConfig, type Config } from "./config.js";
import { forgetSessionCwd, rememberSessionCwd, rememberSummarySession } from "./session-cwd.js";
import { inheritSessionState, sharedSessions, sponsorMarkRebuildForSession } from "./session-registry.js";
import { debug, moduleInstanceId } from "./debug.js";
import { newAssistantOutput } from "./output.js";
import { abortable, lazy } from "./lazy.js";

const PROVIDER_ID = "claude-bridge";

// Full registration policy (first vs later instances, shared vs own registry):
// see the "--- Provider ---" block in activate() below.
const ACTIVE_STREAM_SIMPLE_KEY = Symbol.for("claude-bridge:activeStreamSimple");

const MODELS = buildModels(anthropicModels);

// Whoever had the old askClaude setting on lost the tool on upgrade. Warned at most once
// per module instance, which pi's per-session reruns of the factory below share.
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
		sponsorMarkRebuildForSession(sessionId, event);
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
		register({ api: PROVIDER_ID, stream: streamDirectCall, streamSimple: streamDirectCall });
	}

	async function selectBridge() {
		registerDirect(runtime?.registerApiProvider ?? (await import("@earendil-works/pi-ai/compat")).registerApiProvider);
	}

	return function activate(pi: ExtensionAPI) {
		const config = loadConfig();
		debug("loadConfig:", JSON.stringify(config));
		providerSettings = config.provider ?? {};
		// Opus 4.6 and Sonnet 4.6 need these settings to know if they're eligible for 1M context
		// Validate at the boundary: a non-array here would throw inside every
		// claudeCodeModelId call and brick the extension at activation.
		const forceTwoHundredK = Array.isArray(providerSettings.forceTwoHundredK)
			? providerSettings.forceTwoHundredK.filter((id): id is string => typeof id === "string")
			: undefined;
		longContextSettings = {
			plan: providerSettings.plan ?? "pro",
			longContextExtraUsage: providerSettings.longContextExtraUsage ?? false,
			forceTwoHundredK,
		};
		runtime?.configure(providerSettings, longContextSettings);
		const registeredModels = applyLongContext(MODELS, longContextSettings);

		// Pi session lifecycle events: drop the stream registration
		const clearSession = (event: string) => {
			// Mirrors and rewrite marks stay: each is keyed by its own pi session id,
			// so switching sessions or another session's shutdown erases none of them.
			debug(`${event}: retaining ${sharedSessions.size} shared session${sharedSessions.size === 1 ? "" : "s"}`);

			// Clear the global streamSimple if this instance registered it.
			// This allows /reload to work — the old instance clears the flag so
			// the new instance can register fresh without wrapping stale state.
			const g = globalThis as Record<symbol, any>;
			if (g[ACTIVE_STREAM_SIMPLE_KEY] === streamClaudeAgentSdk) {
				debug(`${event}: clearing ACTIVE_STREAM_SIMPLE_KEY`);
				g[ACTIVE_STREAM_SIMPLE_KEY] = undefined;
			}
		};
		pi.on("session_start", (event, ctx) => {
			if (ctx.ui && ctx.hasUI !== false) {
				ui = ctx.ui;
				runtime?.setUI(ui);
			}
			rememberSessionCwd(ctx.sessionManager.getSessionId(), ctx.cwd);
			if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
				clearSession(`session_start:${event.reason}`);
			}
			if (event.reason === "fork" && event.previousSessionFile) inheritSessionState(event.previousSessionFile, ctx.sessionManager.getSessionId());
			// At session start, not the first bridge query: AskClaude users run other providers.
			// Last, so a host API that throws here can't skip the session bookkeeping above.
			if (config.askClaude?.enabled === true && !askClaudeWarningShown) {
				askClaudeWarningShown = true;
				// Optional calls: hosts that load pi extensions (oh-my-pi) may not implement every API.
				if (!pi.getAllTools?.().some((tool) => tool.name === "AskClaude")) {
					ctx.ui?.notify?.(`claude-bridge: AskClaude is now a separate package. Install it with \`pi install npm:pi-claude-bridge-askclaude\`, or remove "askClaude" from ${globalConfigPath()}.`, "warning");
				}
			}
			if (ctx.model?.provider === PROVIDER_ID) return selectBridge();
			return undefined;
		});
		pi.on("model_select", (event) => event.model.provider === PROVIDER_ID ? selectBridge() : undefined);
		pi.on("session_before_compact", (event, ctx) => {
			rememberSummarySession(event.signal, ctx.sessionManager.getSessionId());
		});
		pi.on("session_before_tree", (event, ctx) => {
			rememberSummarySession(event.signal, ctx.sessionManager.getSessionId());
		});
		// The provider forwards pi's system message whole (toBridgeContext), so there is
		// nothing to record here. agent_start still clears a stale tool rejection: a
		// terminating tool can end the previous run without consuming its rejection (#218).
		pi.on("agent_start", (_event, ctx) => {
			runtime?.clearRejection(ctx.sessionManager.getSessionId());
		});
		pi.on("session_shutdown", (_event, ctx) => {
			forgetSessionCwd(ctx.sessionManager.getSessionId());
			const id = ctx.sessionManager.getSessionId();
			for (const [stream, session] of pending) if (session === id) pending.delete(stream);
			runtime?.closeSessionQueries(id);
			clearSession("session_shutdown");
		});

		// Pi and summary extensions own compaction and branch summaries; native calls use the
		// isolated provider path. Observe the completed rewrite below, not its owner.

		// pi /compact and session-tree navigation (rewind / fork-at-point /
		// branch switch) mutate pi's messages array. Digest sync sees the new
		// content at the next fresh query; parked queries must be discarded now.
		// /compact in particular triggers CC's autocompact-thrashing guard (issue #8). Force the next
		// call down the REBUILD path so CC sees the current history — and, when a
		// query is parked at a tool boundary while this fires, discard that query
		// instead of resuming it (markRebuild, discardRewrittenQuery).
		//
		// Attributed to the compacting session (ctx.sessionManager belongs to the
		// session whose runner fired this), so a subagent compacting while its
		// parent sits parked on the Agent tool result discards nothing — the parent's
		// query is live and its conversation untouched. Registered by every instance
		// of this module; instances sponsoring stale marks forward them to the
		// serving instance via sponsorMarkRebuildForSession.
		pi.on("session_compact", (event, ctx) =>
			onRewrite(ctx.sessionManager.getSessionId(), `session_compact:${event.reason}:willRetry=${event.willRetry}`));
		pi.on("session_tree", (_event, ctx) => onRewrite(ctx.sessionManager.getSessionId(), "session_tree"));

		// Claude Code models expect bash to time out (CC's default is 120s); pi's bash has none.
		// Set it on the execution copy pi hands tool_call handlers, not in the stored call, so
		// pi's history keeps the arguments CC sent and a rebuild matches CC's records (#203).
		// A `background: true` call (added by an extension) doesn't block the turn, so it gets no default.
		pi.on("tool_call", (event, ctx) => {
			if (event.toolName === "bash" && event.input.timeout == null && ctx.model?.provider === PROVIDER_ID
				&& (event.input as { background?: unknown }).background !== true) {
				event.input.timeout = 120;
			}
		});

		// --- Provider ---
		//
		// Registration policy across module instances (a subagent session can load
		// this module fresh): the FIRST instance registers unconditionally at load,
		// which is what puts claude-bridge models in the picker before any session
		// starts. Later instances decide at session_start, when ctx.modelRegistry
		// reveals who owns this session's registry:
		//
		// - Registry already has the provider (host passes the parent's registry down,
		//   e.g. pi-subagents >=0.14.3): skip. Re-registering would overwrite the
		//   parent's pinned streamSimple with this instance's fresh — empty-state —
		//   stream fn, and the parent's next tool-result delivery would route into it.
		// - Registry lacks the provider (host gives the child its own, e.g. older
		//   pi-subagents forks): register, or every claude-bridge/* dispatch in the
		//   child fails with "Model not found" (#91). Even loading the bridge via the
		//   agent's `extensions:` frontmatter didn't help there — the module loaded,
		//   hit the old skip-guard, and the child's registry stayed empty.
		//
		// A per-instance stream fn registered into a per-instance registry is
		// self-consistent: that session's traffic flows through this module state,
		// which starts clean and serves only that session.
		//
		// On session_shutdown (including /reload), clearSession() resets
		// ACTIVE_STREAM_SIMPLE_KEY so a freshly loaded module can register as first
		// again.

		const g = globalThis as Record<symbol, any>;
		const providerConfig = {
			baseUrl: "claude-bridge",
			apiKey: "not-used",
			api: "claude-bridge",
			models: registeredModels,
			streamSimple: streamClaudeAgentSdk,
		};
		if (!g[ACTIVE_STREAM_SIMPLE_KEY]) {
			// First instance: store our streamSimple and register.
			g[ACTIVE_STREAM_SIMPLE_KEY] = streamClaudeAgentSdk;
			pi.registerProvider(PROVIDER_ID, providerConfig);
		} else {
			// Later instance: register only if this session's registry lacks the provider.
			debug(`provider: deferring registration decision to session_start (module=${moduleInstanceId})`);
			pi.on("session_start", (_event, ctx) => {
				if (ctx.modelRegistry.getProvider(PROVIDER_ID)) {
					debug(`provider: registry already has ${PROVIDER_ID}, skipping registration (module=${moduleInstanceId})`);
					return;
				}
				debug(`provider: registry lacks ${PROVIDER_ID}, registering (module=${moduleInstanceId})`);
				pi.registerProvider(PROVIDER_ID, providerConfig);
			});
		}

		if (runtime) registerDirect(runtime.registerApiProvider);
	};
}
