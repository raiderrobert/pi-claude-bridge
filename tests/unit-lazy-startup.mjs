import { it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector";
import { join } from "node:path";
import { promisify } from "node:util";

it("registers without the query runtime and loads both SDKs on first use", async (t) => {
	const inspector = new Session();
	inspector.connect();
	t.after(() => inspector.disconnect());
	const scripts = new Set();
	inspector.on("Debugger.scriptParsed", ({ params }) => scripts.add(params.url));
	await promisify(inspector.post.bind(inspector))("Debugger.enable");
	const loaded = (part) => [...scripts].some((url) => url.includes(part));
	const root = new URL("../", import.meta.url);
	const manifest = JSON.parse(readFileSync(new URL("package.json", root)));
	const dir = process.env.PI_CODING_AGENT_DIR;
	mkdirSync(dir, { recursive: true });
	const provider = { pathToClaudeCodeExecutable: join(dir, "offline-missing-claude") };
	writeFileSync(join(dir, "claude-bridge.json"), JSON.stringify({ provider }));
	const { default: activate } = await import(new URL(manifest.pi.extensions[0], root));
	const handlers = [];
	let select;
	let config;
	activate({
		on(name, fn) {
			if (name === "session_start") handlers.push(fn);
			if (name === "model_select") select = fn;
		},
		registerProvider(id, value) { assert.equal(id, "claude-bridge"); config = value; },
	});
	const sdk = "/@anthropic-ai/claude-agent-sdk/";
	const mcp = "/@modelcontextprotocol/sdk/";
	const cold = () => {
		for (const part of [sdk, mcp, "/@earendil-works/pi-ai/", "/@earendil-works/pi-coding-agent/", "/@earendil-works/pi-tui/", "/cc-session-io/", "/src/mcp-server.ts", "/src/session-sync.ts", "/src/convert.ts", "/src/query-state.ts"]) {
			assert.equal(loaded(part), false, part);
		}
	};
	cold();
	for (const handler of handlers) await handler({ reason: "new" }, { cwd: dir, sessionManager: { getSessionId: () => "cold" } });
	const parentFile = join(dir, "parent.jsonl");
	writeFileSync(parentFile, JSON.stringify({ type: "session", id: "parent" }));
	for (const handler of handlers) {
		await handler({ reason: "fork", previousSessionFile: parentFile }, { cwd: dir, sessionManager: { getSessionId: () => "child" } });
	}
	cold();
	const sources = [...scripts].filter((url) => url.startsWith(new URL("src/", root).href));
	assert.ok(sources.length > 0 && sources.length <= 2, sources.join("\n"));
	const bytes = sources.reduce((total, url) => total + readFileSync(new URL(url)).length, 0);
	assert.ok(bytes <= 12_000, `cold source: ${bytes} bytes`);
	assert.equal(config.models.length, 17);
	const model = { ...config.models[0], api: config.api, provider: "claude-bridge" };
	const context = { messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: [] };
	const call = (signal) => config.streamSimple(model, context, { sessionId: "cold", signal }).result();
	assert.equal((await call(AbortSignal.abort())).stopReason, "aborted");
	cold();
	await select({ model: { provider: "other" } });
	cold();
	const stream = config.streamSimple(model, context, { sessionId: "cold" });
	const events = [];
	for await (const event of stream) events.push(event);
	const output = await stream.result();
	assert.equal(events.at(-1).error, output);
	assert.equal(output.stopReason, "error");
	assert.match(output.errorMessage, /offline-missing-claude|ENOENT/);
	assert.ok(loaded(sdk));
	assert.ok(loaded(mcp));
	const { __test } = await import("../src/index.js");
	const { emptyState } = await import("./lib/session-state.mjs");
	const parent = emptyState("cc-parent", dir);
	__test.setSharedSession("parent", parent);
	assert.deepEqual(__test.getSharedSession("child"), { ...parent, dirtyTail: true });
	assert.equal(parent.dirtyTail, false);
	const { getApiProvider, getModels, resetApiProviders } = await import("@earendil-works/pi-ai/compat");
	const { buildModels, applyLongContext } = await import("../src/models.js");
	assert.deepEqual(config.models, applyLongContext(buildModels(getModels("anthropic")), { plan: "pro", longContextExtraUsage: false }));
	assert.ok(getApiProvider("claude-bridge"));
	resetApiProviders();
	await select({ model });
	assert.ok(getApiProvider("claude-bridge"));
});

it("selecting a bridge model registers direct calls without starting a provider query", async () => {
	const { createExtension } = await import("../src/registration.js");
	const { getApiProvider, resetApiProviders } = await import("@earendil-works/pi-ai/compat");
	resetApiProviders();
	let loads = 0;
	const activate = createExtension(async () => { loads++; throw new Error("unexpected query"); });
	const handlers = {};
	activate({
		on(name, fn) { handlers[name] = fn; },
		registerProvider() {},
	});
	const model = { provider: "claude-bridge" };
	await handlers.session_start({ reason: "new" }, { model, cwd: process.cwd(), sessionManager: { getSessionId: () => "selected" } });
	assert.ok(getApiProvider("claude-bridge"));
	resetApiProviders();
	await handlers.model_select({ model });
	assert.ok(getApiProvider("claude-bridge"));
	assert.equal(loads, 0);
});

it("concurrent calls share a load, cancel independently and retry after failure", async () => {
	const { createExtension } = await import("../src/registration.js");
	let attempts = 0;
	let fail;
	const activate = createExtension(() => {
		attempts++;
		return new Promise((_, reject) => { fail = reject; });
	});
	let provider;
	activate({ on() {}, registerProvider(_id, config) { provider = config; } });
	const model = { ...provider.models[0], api: provider.api, provider: "claude-bridge" };
	const call = (signal) => provider.streamSimple(model, { messages: [] }, { signal }).result();
	const controller = new AbortController();
	const first = call(controller.signal);
	const second = call();
	controller.abort();
	assert.equal((await first).stopReason, "aborted");
	assert.equal(attempts, 1);
	fail(new Error("load failed"));
	assert.equal((await second).errorMessage, "load failed");
	const third = call();
	assert.equal(attempts, 2);
	fail(new Error("retried"));
	assert.equal((await third).errorMessage, "retried");
});
