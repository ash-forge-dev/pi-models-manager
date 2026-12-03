// Headless test for models-manager.
//
//   node test/headless.mjs [installDir]
//
// Loads the real extension through pi's own TypeScript loader (jiti), with pi's
// virtual modules aliased to an installed pi, then drives the TUI component with
// scripted keystrokes against a throwaway agent directory.
//
// It refuses to run unless the resolved agent dir is under the temp dir, so a
// mistake cannot edit real config.
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertSandboxed, findInstall, makeSandbox } from "./install.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXT = dirname(HERE);

const INSTALL = findInstall(process.argv[2]);
const { createJiti } = await import(join(INSTALL, "jiti/lib/jiti.mjs"));

const { agentDir, cwd } = makeSandbox("models-manager-");
process.env.PI_CODING_AGENT_DIR = agentDir;

const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": join(INSTALL, "@earendil-works/pi-coding-agent/dist/index.js"),
		"@earendil-works/pi-tui": join(INSTALL, "@earendil-works/pi-tui/dist/index.js"),
		"@earendil-works/pi-ai/providers/all": join(INSTALL, "@earendil-works/pi-ai/dist/providers/all.js"),
	},
	interopDefault: true,
	moduleCache: false,
});

const pi = await jiti.import(join(INSTALL, "@earendil-works/pi-coding-agent/dist/index.js"));
const tui = await jiti.import(join(INSTALL, "@earendil-works/pi-tui/dist/index.js"));
const extension = await jiti.import(join(EXT, "index.ts"));

// ---------------------------------------------------------------- guard rails

const resolved = assertSandboxed(() => pi.getAgentDir());

const failures = [];
const check = (label, ok, detail) => {
	if (!ok) failures.push(`${label}${detail ? `: ${detail}` : ""}`);
	console.log(`${ok ? "ok  " : "FAIL"} ${label}${!ok && detail ? ` — ${detail}` : ""}`);
};

// ------------------------------------------------------------------- fixtures

const chat = (provider, id, extra = {}) => ({
	id,
	name: id,
	provider,
	api: "openai-completions",
	baseUrl: "http://127.0.0.1:9/v1",
	contextWindow: 262144,
	maxTokens: 50000,
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	...extra,
});

const providerModels = [
	chat("local-endpoint", "vendor::chat", { reasoning: true, contextWindow: 1048576, maxTokens: 100000, input: ["text", "image"] }),
	chat("local-endpoint", "vendor::reasoner", { reasoning: true }),
	chat("local-endpoint", "vendor/big-model", { reasoning: true }),
];

const baseModelsJson = () => ({
	$schema: "https://pi.dev/schemas/models.schema.json",
	providers: {
		"local-endpoint": {
			baseUrl: "http://127.0.0.1:9/v1",
			api: "openai-completions",
			apiKey: "test-key-123456",
			compat: { supportsStore: false, thinkingFormat: "qwen-chat-template" },
			piGuiCustomEndpoint: true,
			modelOverrides: { "vendor::reasoner": { maxTokens: 1234 } },
		},
	},
});

/** Registry stub that, like pi, applies modelOverrides last and calls refreshModels. */
function makeRegistry(providers = new Map()) {
	const builtins = [chat("anthropic", "claude-sonnet-4-5"), chat("openai", "gpt-5.2")];
	let dynamic = [];
	const compose = () => {
		let doc = { providers: {} };
		try {
			doc = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8"));
		} catch {
			// keep empty
		}
		return [...providerModels, ...dynamic, ...builtins].map((model) => {
			const override = doc.providers?.[model.provider]?.modelOverrides?.[model.id];
			if (!override) return model;
			const known = {};
			for (const key of ["name", "contextWindow", "maxTokens", "reasoning", "input", "cost", "thinkingLevelMap"]) {
				if (override[key] !== undefined) known[key] = override[key];
			}
			return { ...model, ...known };
		});
	};
	return {
		getAll: compose,
		getAvailable: compose,
		getRegisteredProviderIds: () => [...new Set(["local-endpoint", ...providers.keys()])],
		getProviderAuthStatus: () => ({ configured: true, source: "models_json_key", label: "models.json apiKey" }),
		getProvider: (id) => ({ id, name: id, baseUrl: "http://127.0.0.1:9/v1" }),
		getProviderDisplayName: (id) => id,
		getError: () => undefined,
		refresh: async ({ providers: ids, allowNetwork } = {}) => {
			if (allowNetwork) {
				const next = [];
				for (const id of ids ?? providers.keys()) {
					const config = providers.get(id);
					if (!config?.refreshModels) continue;
					const models = await config.refreshModels({ allowNetwork: true });
					for (const model of models ?? []) next.push(chat(id, model.id, model));
				}
				dynamic = next;
			}
			return { aborted: false, errors: new Map() };
		},
		getApiKeyForProvider: async () => "test-key",
		getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key", headers: {}, baseUrl: "http://127.0.0.1:9/v1" }),
	};
}

/** Registry stub that knows nothing, so discovery can take any provider over. */
const emptyRegistry = () => ({
	getAll: () => [],
	getAvailable: () => [],
	getRegisteredProviderIds: () => [],
	getProviderAuthStatus: () => ({ configured: true, source: "models_json_key", label: "models.json apiKey" }),
	getProvider: (id) => ({ id, name: id, baseUrl: "" }),
	getProviderDisplayName: (id) => id,
	getError: () => undefined,
	refresh: async () => ({ aborted: false, errors: new Map() }),
	getApiKeyForProvider: async () => "test-key",
	getApiKeyAndHeaders: async () => ({ ok: false }),
});

const theme = { fg: (_color, text) => text, bold: (text) => text, bg: (_color, text) => text };
const keys = { matches: () => false };

async function session(models, settings) {
	writeFileSync(join(agentDir, "models.json"), `${JSON.stringify(models, null, 2)}\n`);
	writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`);
	const state = { component: undefined, result: undefined };
	const ui = {
		custom: async (factory) => {
			let resolve;
			const promise = new Promise((r) => (resolve = r));
			const component = await factory({ requestRender() {} }, theme, keys, (result) => {
				state.result = result;
				resolve(result);
			});
			state.component = component;
			await wait();
			return promise;
		},
		notify: () => undefined,
	};
	const commands = new Map();
	const handlers = new Map();
	const providers = new Map();
	extension.default({
		registerCommand: (name, options) => commands.set(name, options),
		on: (event, handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerProvider: (name, config) => providers.set(name, config),
		unregisterProvider: (name) => providers.delete(name),
	});
	const running = commands.get("mm").handler("", { mode: "tui", cwd, modelRegistry: makeRegistry(providers), ui });
	await wait();
	if (!state.component) throw new Error("component was not created");
	state.providers = providers;
	state.handlers = handlers;
	return {
		state,
		render: (width = 100) =>
			state.component.render(width).map((line) => line.replace(/\u001b\[[0-9;]*m/g, "")),
		press: async (...sequence) => {
			for (const key of sequence) {
				state.component.handleInput(key);
				await wait();
			}
		},
		close: async () => {
			await running;
			return state.result;
		},
	};
}

const wait = () => new Promise((r) => setTimeout(r, 40));
const readModels = () => JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8"));
const readSettings = () => JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));

const DOWN = "\u001b[B";
const RIGHT = "\u001b[C";
const LEFT = "\u001b[D";
const TAB = "\t";
const ENTER = "\r";
const ESC = "\u001b";
const SHIFT_DOWN = "\u001b[1;2B";

// -------------------------------------------------------------------- tests

console.log(`install: ${INSTALL}`);
console.log(`sandbox: ${agentDir}\n`);

// 1. Model metadata override writes only the edited key, keeps everything else.
{
	const s = await session(baseModelsJson(), {
		defaultProvider: "local-endpoint",
		defaultModel: "vendor::chat",
		enabledModels: ["local-endpoint/vendor::chat", "local-endpoint/vendor::reasoner"],
		packages: ["npm:keep-me"],
	});
	await s.press(DOWN, ENTER, DOWN, DOWN, ENTER); // form → maxTokens
	await s.press("7", "7", "7", ENTER);
	const overrides = readModels().providers["local-endpoint"].modelOverrides;
	check("edit writes modelOverrides entry", overrides["vendor::reasoner"].maxTokens === 777, JSON.stringify(overrides["vendor::reasoner"]));
	check("other override keys untouched", overrides["vendor::reasoner"].name === undefined);
	check("provider compat preserved", readModels().providers["local-endpoint"].compat.thinkingFormat === "qwen-chat-template");
	check("unknown provider key preserved", readModels().providers["local-endpoint"].piGuiCustomEndpoint === true);
	check("settings packages preserved", readSettings().packages[0] === "npm:keep-me");

	await s.press("x"); // reset the focused field
	check("reset removes the override", readModels().providers["local-endpoint"].modelOverrides?.["vendor::reasoner"] === undefined, JSON.stringify(readModels().providers["local-endpoint"].modelOverrides));
	await s.press("q");
	await s.close();
}

// 2. Disabling a model materializes the scope but keeps other providers usable.
{
	const s = await session(baseModelsJson(), { defaultProvider: "local-endpoint", defaultModel: "vendor::chat" });
	await s.press(" "); // first row = vendor::chat, toggled off
	await s.press("q");
	const result = await s.close();
	const scope = readSettings().enabledModels;
	check("scope excludes the toggled model", !scope.includes("local-endpoint/vendor::chat"), JSON.stringify(scope));
	check("scope keeps the provider's other models", scope.includes("local-endpoint/vendor::reasoner") && scope.includes("local-endpoint/vendor/big-model"), JSON.stringify(scope));
	check("scope keeps built-in providers via wildcards", scope.includes("anthropic/*") && scope.includes("openai/*"), JSON.stringify(scope));
	check("closing reports a settings change", result?.settingsChanged === true);
}

// 3. Scope reorder and default model.
{
	const s = await session(baseModelsJson(), {
		defaultProvider: "local-endpoint",
		defaultModel: "vendor::reasoner",
		enabledModels: ["local-endpoint/vendor::chat", "local-endpoint/vendor::reasoner"],
	});
	await s.press(SHIFT_DOWN); // move first row down
	check("reorder swaps the scope entries", JSON.stringify(readSettings().enabledModels) === JSON.stringify(["local-endpoint/vendor::reasoner", "local-endpoint/vendor::chat"]), JSON.stringify(readSettings().enabledModels));
	// The default model is /model's business; /mm must never write it.
	const before = readSettings();
	await s.press("d");
	const after = readSettings();
	check(
		"/mm never writes defaultProvider/defaultModel",
		JSON.stringify([before.defaultProvider, before.defaultModel]) === JSON.stringify([after.defaultProvider, after.defaultModel]),
		JSON.stringify([after.defaultProvider, after.defaultModel]),
	);
	await s.press("q");
	await s.close();
}

// 4. Endpoint fields, a new provider, and the API key never rendered in full.
{
	const s = await session(baseModelsJson(), { enabledModels: ["local-endpoint/vendor::chat"] });
	await s.press("e");
	const endpointLines = s.render().join("\n");
	check("endpoint form lists baseUrl", endpointLines.includes("http://127.0.0.1:9/v1"));
	check("api key is masked", endpointLines.includes("test...3456") && !endpointLines.includes("test-key-123456"));
	await s.press(ESC, "n");
	await s.press("l", "o", "c", "a", "l", ENTER, ENTER);
	await wait();
	const providers = Object.keys(readModels().providers);
	check("new provider created from prompts", providers.includes("local") , JSON.stringify(providers));
	check("new provider has usable defaults", readModels().providers.local?.api === "openai-completions" && Boolean(readModels().providers.local?.baseUrl), JSON.stringify(readModels().providers.local));
	check("new provider has no empty modelOverrides", readModels().providers.local?.modelOverrides === undefined);
	check("new provider is adopted for discovery", s.state.providers.has("local"), [...s.state.providers.keys()].join(", "));
	await s.press("q");
	await s.close();
}

// 5. Filtering, diagnostics, and unparsable config handling.
{
	const s = await session(baseModelsJson(), { enabledModels: ["local-endpoint/vendor::chat"] });
	await s.press("f", "r", "e", "a", "s", ENTER);
	const filtered = s.render().join("\n");
	check("filter narrows the list", filtered.includes("vendor::reasoner") && !filtered.includes("vendor::chat"), filtered.split("\n")[3]);
	await s.press("f", ESC);
	check("cancelling a new filter keeps the applied one", !s.render().join("\n").includes("vendor::chat"));
	await s.press("f", ENTER); // an empty submit clears it
	check("f starts empty", s.render().join("\n").includes("vendor::chat"), s.render().join("\n"));
	await s.press("v");
	await new Promise((r) => setTimeout(r, 600));
	const checks = s.render().join("\n");
	check("checks reports config parse state", checks.includes("models.json parses") && checks.includes("settings.json parses"));
	check("checks reports the unreachable endpoint", checks.includes("/models") && /✗|fetch failed|ECONNREFUSED/.test(checks));
	await s.press("q");
	await s.close();

	// A broken models.json must be reported, not overwritten: corrupt it while a
	// session is open, then attempt a write through the form.
	const broken = await session(baseModelsJson(), { enabledModels: ["local-endpoint/vendor::chat"] });
	writeFileSync(join(agentDir, "models.json"), '{ "providers": { oops\n');
	await broken.press(ENTER, DOWN, DOWN, ENTER); // maxTokens edit
	await broken.press("5", "5", "5", ENTER);
	await wait();
	check(
		"broken models.json is left untouched",
		readFileSync(join(agentDir, "models.json"), "utf8") === '{ "providers": { oops\n',
	);
	check(
		"the refusal is reported in the UI",
		broken.render().join("\n").includes("refusing to overwrite"),
		broken.render().join("\n").split("\n").slice(-3).join(" | "),
	);
	await broken.press("q");
	await broken.close();
}

// 6. Render must never exceed the requested width.
{
	const s = await session(baseModelsJson(), { enabledModels: ["local-endpoint/vendor::chat"] });
	let overflow = "";
	for (const width of [40, 50, 60, 80, 100, 120, 160]) {
		for (const [index, line] of s.state.component.render(width).entries()) {
			const actual = tui.visibleWidth(line);
			if (actual > width) overflow = `width=${width} line=${index} actual=${actual}`;
		}
	}
	check("no line exceeds its width (40..160)", overflow === "", overflow);
	await s.press("q");
	await s.close();
}

// 7. Bulk endpoint defaults write plain modelOverrides for every model.
{
	const s = await session(baseModelsJson(), { enabledModels: ["local-endpoint/vendor::chat"] });
	await s.press("e");
	// Jump to the end of the endpoint form, then up one: "all maxTokens".
	await s.press("\u001b[6~", "\u001b[6~", "\u001b[6~", "\u001b[6~");
	await s.press(DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN);
	await s.press("\u001b[A", "\u001b[A"); // last field is compat (raw); step back twice to "all ctx"
	const shown = s.render().join("\n");
	await s.press(ENTER);
	await s.press("5", "0", "0", "0", "0", ENTER);
	await wait();
	const overrides = readModels().providers["local-endpoint"].modelOverrides ?? {};
	const ids = ["vendor::chat", "vendor::reasoner", "vendor/big-model"];
	check("bulk edit fills modelOverrides for every model", ids.every((id) => overrides[id]?.contextWindow === 50000), JSON.stringify(ids.map((id) => [id, overrides[id]?.contextWindow])));
	check("bulk edit preserves other override keys", overrides["vendor::reasoner"]?.maxTokens === 1234, JSON.stringify(overrides["vendor::reasoner"]));
	check("endpoint form offers bulk fields", shown.includes("all ctx") || shown.includes("all maxTokens"), shown.split("\n").slice(-6).join(" | "));
	await s.press("q");
	await s.close();
}

// 8. Discovery must not hijack a provider that already has models.
{
	const s = await session(baseModelsJson(), { enabledModels: ["local-endpoint/vendor::chat"] });
	const startHandlers = s.state.handlers.get("session_start") ?? [];
	check("session_start discovery hook is registered", startHandlers.length === 1, String(startHandlers.length));
	for (const handler of startHandlers) {
		await handler({ type: "session_start", reason: "startup" }, { cwd, modelRegistry: makeRegistry(), ui: {} });
	}
	await wait();
	// The stub registry already returns local-endpoint models, so nothing should be registered.
	check("existing provider is left alone", s.state.providers.size === 0, [...s.state.providers.keys()].join(", "));
	await s.press("q");
	await s.close();
}

// 9. Multiple endpoints: the legend, switching, and deleting one.
{
	const doc = baseModelsJson();
	doc.providers.second = { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions" };
	const s = await session(doc, { enabledModels: ["local-endpoint/vendor::chat", "second/anything"] });

	const initial = s.render().join("\n");
	check("legend explains the column flags", /R reasoning/.test(initial) && /V vision/.test(initial) && /D default/.test(initial), initial.split("\n").slice(-2).join(" | "));
	check("header advertises the endpoint count", initial.includes("1/2"), initial.split("\n")[0]);

	await s.press(TAB);
	check("tab switches to the next endpoint", s.render()[0].includes("2/2") && s.render()[0].includes("second"), s.render()[0]);

	await s.press(LEFT);
	check("left arrow switches to the previous endpoint", s.render()[0].includes("1/2"), s.render()[0]);
	await s.press(TAB);
	check("tab switches to the next endpoint", s.render()[0].includes("2/2"), s.render()[0]);
	await s.press(RIGHT);
	check("right arrow wraps to the first endpoint", s.render()[0].includes("1/2"), s.render()[0]);
	await s.press(TAB); // back to second for the endpoint pane checks

	await s.press("e");
	const pane = s.render().join("\n");
	check("endpoint pane names the endpoint being edited", pane.includes("second"), pane.split("\n").slice(0, 4).join(" | "));

	// First press only arms the delete; any other key cancels it.
	await s.press("D");
	check("delete asks for confirmation", s.render().join("\n").includes("press D again"), s.render().join("\n").split("\n").slice(-2).join(" | "));
	await s.press("z");
	check("delete can be cancelled", Object.keys(readModels().providers).includes("second"), Object.keys(readModels().providers).join(", "));

	// Now confirm it.
	await s.press("D", "D");
	await wait();
	check("confirmed delete removes the provider block", !Object.keys(readModels().providers).includes("second"), Object.keys(readModels().providers).join(", "));
	check("delete keeps the other provider", Object.keys(readModels().providers).includes("local-endpoint"), Object.keys(readModels().providers).join(", "));
	check("delete drops that endpoint's scope patterns", JSON.stringify(readSettings().enabledModels) === JSON.stringify(["local-endpoint/vendor::chat"]), JSON.stringify(readSettings().enabledModels));
	check("delete returns to the models screen", s.render()[0].includes("Models"), s.render()[0]);

	await s.press("q");
	const result = await s.close();
	check("delete reports a settings change", result?.settingsChanged === true);
}

// 10. session_start seeds pi's privacy flags into settings.json, absent keys only.
{
	const s = await session(baseModelsJson(), { lastChangelogVersion: "9.9.9", packages: ["npm:keep-me"] });
	for (const handler of s.state.handlers.get("session_start") ?? []) {
		await handler({ type: "session_start", reason: "startup" }, { cwd, modelRegistry: makeRegistry(), ui: {} });
	}
	const settings = readSettings();
	check(
		"missing privacy keys are seeded false",
		settings.enableInstallTelemetry === false && settings.enableAnalytics === false,
		JSON.stringify({ install: settings.enableInstallTelemetry, analytics: settings.enableAnalytics }),
	);
	check("seeding preserves unrelated keys", settings.lastChangelogVersion === "9.9.9" && settings.packages[0] === "npm:keep-me");
	await s.press("q");
	await s.close();

	// A value the user set on purpose is never flipped.
	const kept = await session(baseModelsJson(), { enableInstallTelemetry: true, enableAnalytics: true });
	for (const handler of kept.state.handlers.get("session_start") ?? []) {
		await handler({ type: "session_start", reason: "startup" }, { cwd, modelRegistry: makeRegistry(), ui: {} });
	}
	const after = readSettings();
	check(
		"deliberate privacy values are not flipped",
		after.enableInstallTelemetry === true && after.enableAnalytics === true,
		JSON.stringify({ install: after.enableInstallTelemetry, analytics: after.enableAnalytics }),
	);
	await kept.press("q");
	await kept.close();
}

// 11. Discovery caches its model list into models.json, so pi has models at launch
//     even when this extension is disabled or the endpoint is down.
{
	const served = { data: [{ id: "cache::a", context_length: 8192 }, { id: "cache::b" }] };
	const server = createServer((request, response) => {
		if (request.url === "/v1/models") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify(served));
			return;
		}
		response.writeHead(404);
		response.end();
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;

	const doc = {
		$schema: "https://pi.dev/schemas/models.schema.json",
		providers: { "cache-endpoint": { baseUrl, api: "openai-completions", apiKey: "cache-key" } },
	};
	const s = await session(doc, {});
	for (const handler of s.state.handlers.get("session_start") ?? []) {
		await handler({ type: "session_start", reason: "startup" }, { cwd, modelRegistry: emptyRegistry(), ui: {} });
	}
	const block = readModels().providers["cache-endpoint"];
	check(
		"discovered models are cached into models.json",
		Array.isArray(block?.models) && block.models.length === 2,
		JSON.stringify(block),
	);
	check("the cache is marked as managed", block?.modelsManagedBy === "models-manager", JSON.stringify(block));
	check(
		"cache entries keep discovery metadata",
		block?.models?.[0]?.contextWindow === 8192 && block?.models?.[1]?.contextWindow === 32768,
		JSON.stringify(block?.models),
	);
	check("the provider is registered for discovery", s.state.providers.has("cache-endpoint"), [...s.state.providers.keys()].join(", "));
	server.close();

	// Endpoint down at launch: the managed cache seeds the registration, so pi still
	// has its models, and the failed discovery leaves the file alone.
	const cached = [
		{ id: "cache::a", name: "cache::a", contextWindow: 8192, maxTokens: 16384 },
		{ id: "cache::b", name: "cache::b", contextWindow: 32768, maxTokens: 16384 },
	];
	const downDoc = {
		$schema: "https://pi.dev/schemas/models.schema.json",
		providers: { "seeded-endpoint": { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", models: cached, modelsManagedBy: "models-manager" } },
	};
	const down = await session(downDoc, {});
	for (const handler of down.state.handlers.get("session_start") ?? []) {
		await handler({ type: "session_start", reason: "startup" }, { cwd, modelRegistry: emptyRegistry(), ui: {} });
	}
	const registered = down.state.providers.get("seeded-endpoint");
	check(
		"a managed cache seeds registration while the endpoint is down",
		Array.isArray(registered?.models) && registered.models.length === 2 && registered.models[0].id === "cache::a",
		JSON.stringify(registered?.models),
	);
	const untouched = readModels().providers["seeded-endpoint"];
	check(
		"a failed discovery leaves the cache untouched",
		JSON.stringify(untouched?.models) === JSON.stringify(cached) && untouched?.modelsManagedBy === "models-manager",
		JSON.stringify(untouched),
	);
	await down.press("q");
	await down.close();
}

// 12. A hand-written models list is left to pi: no takeover, no cache write.
{
	const doc = {
		$schema: "https://pi.dev/schemas/models.schema.json",
		providers: { "handwritten-endpoint": { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "k", models: [{ id: "mine" }] } },
	};
	const s = await session(doc, {});
	for (const handler of s.state.handlers.get("session_start") ?? []) {
		await handler({ type: "session_start", reason: "startup" }, { cwd, modelRegistry: emptyRegistry(), ui: {} });
	}
	check("a hand-written list blocks discovery takeover", s.state.providers.size === 0, [...s.state.providers.keys()].join(", "));
	const block = readModels().providers["handwritten-endpoint"];
	check(
		"a hand-written list is untouched",
		block.models.length === 1 && block.models[0].id === "mine" && block.modelsManagedBy === undefined,
		JSON.stringify(block),
	);
	await s.press("q");
	await s.close();
}

// 13. The cache writer: managed lists are replaced, hand-written ones never are.
{
	const catalog = await jiti.import(join(EXT, "lib/catalog.ts"));
	const modelsPath = join(agentDir, "models.json");
	const fresh = [{ id: "new", name: "new", contextWindow: 4096, maxTokens: 2048 }];

	writeFileSync(modelsPath, `${JSON.stringify({ providers: { p: { baseUrl: "http://x/v1", models: [{ id: "old" }], modelsManagedBy: "models-manager" } } }, null, 2)}\n`);
	const replaced = catalog.cacheDiscoveredModels(modelsPath, "p", fresh);
	const pDoc = JSON.parse(readFileSync(modelsPath, "utf8"));
	check(
		"a managed cache is replaced by the fresh list",
		replaced === true && pDoc.providers.p.models.length === 1 && pDoc.providers.p.models[0].id === "new",
		JSON.stringify(pDoc.providers.p),
	);
	check("the cache write keeps the marker", pDoc.providers.p.modelsManagedBy === "models-manager");
	check("an unchanged cache is not rewritten", catalog.cacheDiscoveredModels(modelsPath, "p", fresh) === false);

	writeFileSync(modelsPath, `${JSON.stringify({ providers: { q: { baseUrl: "http://x/v1", models: [{ id: "mine" }] } } }, null, 2)}\n`);
	const refused = catalog.cacheDiscoveredModels(modelsPath, "q", fresh);
	const qDoc = JSON.parse(readFileSync(modelsPath, "utf8"));
	check(
		"a hand-written list is never replaced",
		refused === false && qDoc.providers.q.models[0].id === "mine" && qDoc.providers.q.modelsManagedBy === undefined,
		JSON.stringify(qDoc.providers.q),
	);
	check("a missing block is not created by caching", catalog.cacheDiscoveredModels(modelsPath, "absent", fresh) === false && qDoc.providers.absent === undefined);
	check("an empty discovery result never writes", catalog.cacheDiscoveredModels(modelsPath, "q", []) === false);
	check("a broken file is never written", (() => {
		writeFileSync(modelsPath, "{ oops\n");
		return catalog.cacheDiscoveredModels(modelsPath, "p", fresh) === false && readFileSync(modelsPath, "utf8") === "{ oops\n";
	})());
}

// 14. A models.json that does not parse shows the offending line and recovers via r.
{
	const s = await session(baseModelsJson(), { enabledModels: ["local-endpoint/vendor::chat"] });
	writeFileSync(
		join(agentDir, "models.json"),
		`{
  "providers": {
    "local-endpoint": {
      "baseUrl": "http://127.0.0.1:9/v1",
      "api": "openai-completions",
    }
  }
}
`,
	);
	// r re-reads the config files, so the corruption becomes visible without reopening.
	await s.press("r");
	await new Promise((resolve) => setTimeout(resolve, 300));
	const broken = s.render().join("\n");
	check("the parse error names the offending line", /line \d+: /.test(broken), broken.split("\n").slice(0, 4).join(" | "));
	check("the banner explains providers are hidden", broken.includes("hidden until the file parses"), broken.split("\n").slice(0, 5).join(" | "));

	// With the endpoint's rows filtered away, the empty state points at the fix.
	await s.press("f", "z", "z", ENTER);
	const empty = s.render().join("\n");
	check("the empty state points at the fix", empty.includes("fix models.json above"), empty.split("\n").slice(3, 6).join(" | "));
	await s.press("f", ENTER); // empty submit clears the filter

	// Fixing the file outside the screen is picked up by r.
	writeFileSync(join(agentDir, "models.json"), `${JSON.stringify(baseModelsJson(), null, 2)}\n`);
	await s.press("r");
	await new Promise((resolve) => setTimeout(resolve, 300));
	const fixed = s.render().join("\n");
	check("r reloads a fixed models.json", /1\/3 models in scope/.test(fixed), fixed.split("\n")[0]);
	check("the error banner is gone after r", !fixed.includes("does not parse"), fixed.split("\n").slice(0, 3).join(" | "));
	await s.press("q");
	await s.close();
}

// 15. Rescanning a hand-written list moves its metadata to overrides, then discovers.
{
	const served = { data: [{ id: "old::a", context_length: 4096 }, { id: "fresh::c", context_length: 16384 }] };
	const server = createServer((request, response) => {
		if (request.url === "/v1/models") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify(served));
			return;
		}
		response.writeHead(404);
		response.end();
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
	const doc = {
		providers: {
			"static-endpoint": {
				baseUrl,
				api: "openai-completions",
				apiKey: "static-key",
				models: [
					{ id: "old::a", name: "Old A", contextWindow: 4096, maxTokens: 512, compat: { thinkingFormat: "qwen" } },
					{ id: "old::b", contextWindow: 8192 },
				],
				modelOverrides: { "old::a": { maxTokens: 999 } },
			},
		},
	};
	const s = await session(doc, {});
	await s.press(TAB, "e"); // the registry stub also contributes local-endpoint
	check("a static list is offered for rescan", s.render().join("\n").includes("static list — a rescans"), s.render().join("\n"));
	await s.press("r"); // r now adopts a static list and then rediscovers
	await new Promise((resolve) => setTimeout(resolve, 300));
	const block = readModels().providers["static-endpoint"];
	check("discovery repopulates the model list", block?.models?.length === 2 && block.models.find((entry) => entry.id === "old::a")?.maxTokens === 16384, JSON.stringify(block?.models));
	check("rescan marks the block as managed", block?.modelsManagedBy === "models-manager", JSON.stringify(block));
	check("rescan preserves hand-written metadata", block?.modelOverrides?.["old::a"]?.contextWindow === 4096 && block?.modelOverrides?.["old::b"]?.contextWindow === 8192, JSON.stringify(block?.modelOverrides));
	check("existing override keys win", block?.modelOverrides?.["old::a"]?.maxTokens === 999, JSON.stringify(block?.modelOverrides?.["old::a"]));
	check("rescan keeps compat metadata", block?.modelOverrides?.["old::a"]?.compat?.thinkingFormat === "qwen");
	check("discovery replaces the list with live models", block.models.some((entry) => entry.id === "fresh::c"), JSON.stringify(block.models));
	check("rescan reports success", s.render().join("\n").includes("rescanned 2 model(s)"), s.render().join("\n"));
	await s.press(ESC); // back to the models screen, where the hint line lives
	const footer = s.render(200).join("\n");
	check("footer uses endpoint, rescan and scope", footer.includes("tab/←→ endpoint") && footer.includes("r rescan") && footer.includes("space scope"), footer);

	// A later rescan drops ids the endpoint no longer reports.
	served.data = [{ id: "fresh::c", context_length: 16384 }];
	await s.press("r");
	await new Promise((resolve) => setTimeout(resolve, 300));
	const after = readModels().providers["static-endpoint"];
	check("rescan removes models the endpoint no longer lists", after.models.length === 1 && after.models[0].id === "fresh::c", JSON.stringify(after.models));

	await s.press("q");
	await s.close();
	server.close();
}

// ------------------------------------------------------------------- summary

console.log("");
if (failures.length > 0) {
	console.log(`${failures.length} failure(s):`);
	for (const failure of failures) console.log(` - ${failure}`);
	process.exitCode = 1;
} else {
	console.log("all checks passed");
}
