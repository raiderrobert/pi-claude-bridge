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
	let config;
	activate({
		on(name, fn) { if (name === "session_start") handlers.push(fn); },
		registerProvider(id, value) { assert.equal(id, "claude-bridge"); config = value; },
	});
	const sdk = "/@anthropic-ai/claude-agent-sdk/";
	const mcp = "/@modelcontextprotocol/sdk/";
	const cold = () => {
		for (const part of [sdk, mcp, "/cc-session-io/", "/src/mcp-server.ts", "/src/session-sync.ts", "/src/convert.ts", "/src/query-state.ts"]) {
			assert.equal(loaded(part), false, part);
		}
	};
	cold();
	for (const handler of handlers) await handler({ reason: "new" }, { cwd: dir, sessionManager: { getSessionId: () => "cold" } });
	cold();
	assert.ok(config.models.length);
	const model = { ...config.models[0], api: config.api, provider: "claude-bridge" };
	const context = { messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: [] };
	const call = (signal) => config.streamSimple(model, context, { sessionId: "cold", signal }).result();
	assert.equal((await call(AbortSignal.abort())).stopReason, "aborted");
	cold();
	const output = await call();
	assert.equal(output.stopReason, "error");
	assert.match(output.errorMessage, /offline-missing-claude|ENOENT/);
	assert.ok(loaded(sdk));
	assert.ok(loaded(mcp));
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
