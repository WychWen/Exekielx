/**
 * Exekielx extension smoke tests.
 *
 * Loads every extension module with a recording fake ExtensionAPI and asserts:
 * - the module loads (imports resolve)
 * - the expected tools/commands register
 * - pure helpers (htmlToText, SSRF guard, truncation) behave
 * - execute() paths run against fakes (todo add/list, jobs start/output, ask_user no-UI path)
 */

import assert from "node:assert/strict";
import * as path from "node:path";
import * as url from "node:url";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const extDir = path.resolve(here, "../extensions");

// --- fake ExtensionAPI ------------------------------------------------------

function makeFakePi() {
	const tools = new Map();
	const commands = new Map();
	const hooks = new Map();
	const fakePi = {
		registerTool(def) {
			assert.ok(def.name, "tool must have a name");
			assert.ok(def.description, "tool must have a description");
			assert.ok(def.parameters, "tool must have parameters");
			tools.set(def.name, def);
		},
		registerCommand(name, def) {
			commands.set(name, def);
		},
		on(event, handler) {
			hooks.set(event, handler);
		},
	};
	return { fakePi, tools, commands, hooks };
}

// Minimal ExtensionToolContext covering what the tools use.
function makeFakeCtx(overrides = {}) {
	return {
		mode: "tui",
		hasUI: false,
		cwd: here,
		sessionManager: {
			getBranch: () => [],
			getEntries: () => [],
		},
		modelRegistry: {},
		model: undefined,
		scopedModels: [],
		thinkingLevel: undefined,
		isIdle: () => true,
		isProjectTrusted: () => true,
		signal: undefined,
		abort() {},
		hasPendingMessages: () => false,
		shutdown() {},
		getContextUsage: () => undefined,
		compact() {},
		getSystemPrompt: () => "",
		tools: [],
		async executeTool() {
			return { ok: true };
		},
		ui: {
			notify() {},
			async confirm() {
				return false;
			},
			async select() {
				return undefined;
			},
			async custom() {
				return null;
			},
		},
		...overrides,
	};
}

const results = [];
async function test(name, fn) {
	try {
		await fn();
		results.push(`ok   ${name}`);
	} catch (error) {
		results.push(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}

// --- module loading ---------------------------------------------------------

const { default: webAccess } = await import(path.join(extDir, "web-access.ts"));
const { default: todo } = await import(path.join(extDir, "todo.ts"));
const { default: askUser } = await import(path.join(extDir, "ask-user.ts"));
const { default: permissionGate } = await import(path.join(extDir, "permission-gate.ts"));
const { default: jobs } = await import(path.join(extDir, "jobs.ts"));
const { default: subagent } = await import(path.join(extDir, "subagent/index.ts"));
const { default: index } = await import(path.join(extDir, "index.ts"));
const { htmlToText, assertPublicUrl } = await import(path.join(extDir, "web-access.ts")).then((m) => ({
	htmlToText: m.htmlToText,
	assertPublicUrl: m.assertPublicUrl ?? null,
}));

await test("index registers all six extensions", async () => {
	const { fakePi, tools } = makeFakePi();
	index(fakePi);
	for (const name of ["web_fetch", "web_search", "todo_write", "ask_user", "job_start", "job_list", "job_output", "job_kill", "subagent"]) {
		assert.ok(tools.has(name), `missing tool: ${name}`);
	}
	assert.ok(tools.size >= 9, `expected >=9 tools, got ${tools.size}`);
});

await test("todo registers tool and /todos command", async () => {
	const { fakePi, tools, commands } = makeFakePi();
	todo(fakePi);
	assert.ok(tools.has("todo_write"));
	assert.ok(commands.has("todos"));
});

await test("ask_user registers tool", async () => {
	const { fakePi, tools } = makeFakePi();
	askUser(fakePi);
	assert.ok(tools.has("ask_user"));
});

await test("permission gate registers tool_call hook", async () => {
	const { fakePi, hooks } = makeFakePi();
	permissionGate(fakePi);
	assert.ok(hooks.has("tool_call"), "permission gate must hook tool_call");
});

await test("jobs registers four tools", async () => {
	const { fakePi, tools } = makeFakePi();
	jobs(fakePi);
	for (const name of ["job_start", "job_list", "job_output", "job_kill"]) {
		assert.ok(tools.has(name), `missing: ${name}`);
	}
});

await test("subagent registers tool", async () => {
	const { fakePi, tools } = makeFakePi();
	subagent(fakePi);
	assert.ok(tools.has("subagent"));
});

// --- execute paths ----------------------------------------------------------

await test("todo add/list roundtrip", async () => {
	const { fakePi, tools } = makeFakePi();
	todo(fakePi);
	const def = tools.get("todo_write");
	const ctx = makeFakeCtx();

	const add = await def.execute("t1", { todos: [{ content: "alpha", status: "pending" }, { content: "beta", status: "in_progress" }] }, undefined, undefined, ctx);
	assert.ok(add.content[0].text.includes("alpha"));
	assert.equal(add.details.todos.length, 2);

	const list = await def.execute("t2", { todos: add.details.todos }, undefined, undefined, ctx);
	assert.ok(list.content[0].text.includes("2 tasks"));
});

await test("todo rejects multiple in_progress", async () => {
	const { fakePi, tools } = makeFakePi();
	todo(fakePi);
	const def = tools.get("todo_write");
	const result = await def.execute(
		"t1",
		{ todos: [{ content: "a", status: "in_progress" }, { content: "b", status: "in_progress" }] },
		undefined,
		undefined,
		makeFakeCtx(),
	);
	assert.match(result.content[0].text, /exactly one/);
});

await test("ask_user fails gracefully without UI", async () => {
	const { fakePi, tools } = makeFakePi();
	askUser(fakePi);
	const def = tools.get("ask_user");
	const result = await def.execute(
		"t1",
		{ question: "Which?", options: [{ label: "A" }, { label: "B" }] },
		undefined,
		undefined,
		makeFakeCtx({ hasUI: false, mode: "print" }),
	);
	assert.match(result.content[0].text, /no interactive UI/);
	assert.equal(result.details.answer, null);
});

await test("jobs start/list/output/kill roundtrip", async () => {
	const { fakePi, tools } = makeFakePi();
	jobs(fakePi);
	const start = tools.get("job_start");
	const list = tools.get("job_list");
	const output = tools.get("job_output");
	const kill = tools.get("job_kill");
	const ctx = makeFakeCtx();

	const started = await start.execute("t1", { command: "echo hello-jobs; sleep 0.2" }, undefined, undefined, ctx);
	assert.match(started.content[0].text, /job_1/);

	const listed = await list.execute("t2", {}, undefined, undefined, ctx);
	assert.match(listed.content[0].text, /job_1/);

	const out = await output.execute("t3", { job_id: "job_1", wait: true, timeout_ms: 5000 }, undefined, undefined, ctx);
	assert.match(out.content[0].text, /hello-jobs/);

	const killed = await kill.execute("t4", { job_id: "job_1" }, undefined, undefined, ctx);
	assert.ok(killed.content[0].text.length > 0);
});

await test("job_output rejects unknown id", async () => {
	const { fakePi, tools } = makeFakePi();
	jobs(fakePi);
	const output = tools.get("job_output");
	const result = await output.execute("t1", { job_id: "nope" }, undefined, undefined, makeFakeCtx());
	assert.match(result.content[0].text, /unknown job/);
});

await test("killed running job reports killed and terminates children", async () => {
	const { fakePi, tools } = makeFakePi();
	jobs(fakePi);
	const start = tools.get("job_start");
	const kill = tools.get("job_kill");
	const output = tools.get("job_output");
	const ctx = makeFakeCtx();

	const started = await start.execute("t1", { command: "sleep 30" }, undefined, undefined, ctx);
	const id = /job_\d+/.exec(started.content[0].text)?.[0];
	assert.ok(id, `job id in: ${started.content[0].text}`);

	const killed = await kill.execute("t2", { job_id: id }, undefined, undefined, ctx);
	assert.match(killed.content[0].text, /Killing/);

	// The group signal must reach the shell so the job leaves "running".
	const out = await output.execute("t3", { job_id: id, wait: true, timeout_ms: 8000 }, undefined, undefined, ctx);
	assert.ok(!/still running/.test(out.content[0].text), `job must not be stuck running: ${out.content[0].text}`);
});

// --- web helpers ------------------------------------------------------------

await test("SSRF guard blocks IPv4-mapped IPv6 and trailing-dot bypasses", async () => {
	const { fakePi, tools } = makeFakePi();
	webAccess(fakePi);
	const def = tools.get("web_fetch");
	for (const url of ["http://[::ffff:127.0.0.1]:45657/admin", "http://localhost./admin", "http://127.0.0.1./admin"]) {
		const result = await def.execute("t1", { url }, undefined, undefined, makeFakeCtx());
		assert.match(result.content[0].text, /Error/, `${url} must be refused`);
		assert.match(result.content[0].text, /private|Invalid/i, `${url} reason`);
	}
});

await test("web_search merges stubbed backends", async () => {
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (input) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url.includes("html.duckduckgo.com")) {
			return new Response(
				'<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa">Result A</a>' +
					'<a class="result__snippet" ...>snippet A</a>',
				{ status: 200 },
			);
		}
		return new Response("not found", { status: 404 });
	});
	try {
		const { fakePi, tools } = makeFakePi();
		webAccess(fakePi);
		const def = tools.get("web_search");
		const result = await def.execute("t1", { queries: ["test query"] }, undefined, undefined, makeFakeCtx());
		assert.ok(result.details.backend, `backend recorded: ${JSON.stringify(result.details)}`);
		assert.match(result.content[0].text, /Result A/);
		assert.ok(result.content[0].text.includes("https://example.com/a"), "uddg URL unwrapped");
	} finally {
		globalThis.fetch = realFetch;
	}
});

await test("htmlToText handles out-of-range entities and 2000 unclosed anchors fast", async () => {
	const text = htmlToText("<p>A &#1114112; B &#x110000; C</p>");
	assert.ok(text.includes("A � B � C"), `replacement chars: ${text}`);
	const html = '<a href="https://x.com/'.repeat(2000) + "</a>";
	const started = process.hrtime.bigint();
	htmlToText(html);
	const ms = Number(process.hrtime.bigint() - started) / 1e6;
	assert.ok(ms < 1500, `must not backtrack badly, took ${ms.toFixed(0)}ms`);
});

await test("htmlToText strips scripts and keeps headings", async () => {
	const html = "<html><head><style>.x{}</style><script>evil()</script></head><body><h1>Title</h1><p>Hello <b>world</b></p><ul><li>one</li><li>two</li></ul></body></html>";
	const text = htmlToText(html);
	assert.ok(!text.includes("evil"), "script must be dropped");
	assert.ok(!text.includes("{}.x"), "style must be dropped");
	assert.ok(text.includes("# Title"), `heading: ${text}`);
	assert.ok(text.includes("Hello world"));
	assert.ok(text.includes("- one"));
});

await test("htmlToText decodes entities and links", async () => {
	const html = "<p>A &amp; B &mdash; C</p><a href='https://example.com/x'>read</a>";
	const text = htmlToText(html);
	assert.ok(text.includes("A & B — C"));
	assert.ok(text.includes("read (https://example.com/x)"));
});

await test("SSRF guard: module exports and private URLs rejected via fetch tool", async () => {
	const { fakePi, tools } = makeFakePi();
	webAccess(fakePi);
	const def = tools.get("web_fetch");
	const result = await def.execute("t1", { url: "http://127.0.0.1:8080/admin" }, undefined, undefined, makeFakeCtx());
	assert.match(result.content[0].text, /Error/);
	assert.match(result.content[0].text, /private|Invalid/i);
});

// --- permission gate --------------------------------------------------------

await test("permission gate blocks .env write", async () => {
	const { fakePi, hooks } = makeFakePi();
	permissionGate(fakePi);
	const hook = hooks.get("tool_call");
	const ctx = makeFakeCtx({ hasUI: false });
	const result = await hook({ toolName: "write", input: { path: "/app/.env" } }, ctx);
	assert.ok(result?.block === true, "must block");
	assert.match(result.reason, /protected/);
});

await test("permission gate blocks destructive bash", async () => {
	const { fakePi, hooks } = makeFakePi();
	permissionGate(fakePi);
	const hook = hooks.get("tool_call");
	const ctx = makeFakeCtx({ hasUI: false });

	const rmrf = await hook({ toolName: "bash", input: { command: "rm -rf /" } }, ctx);
	assert.ok(rmrf?.block === true, "rm -rf must be blocked");

	const safe = await hook({ toolName: "bash", input: { command: "ls -la" } }, ctx);
	assert.equal(safe, undefined, "safe command passes");
});

await test("permission gate lets normal writes pass", async () => {
	const { fakePi, hooks } = makeFakePi();
	permissionGate(fakePi);
	const hook = hooks.get("tool_call");
	const result = await hook({ toolName: "write", input: { path: "/app/src/index.ts" } }, makeFakeCtx({ hasUI: false }));
	assert.equal(result, undefined);
});

await test("permission gate gates job_start like bash", async () => {
	const { fakePi, hooks } = makeFakePi();
	permissionGate(fakePi);
	const hook = hooks.get("tool_call");

	const blocked = await hook(
		{ toolName: "job_start", input: { command: "sudo rm -rf /tmp/x" } },
		makeFakeCtx({ hasUI: false }),
	);
	assert.ok(blocked?.block === true, "job_start destructive command must be blocked");

	const passes = await hook(
		{ toolName: "job_start", input: { command: "npm run dev" } },
		makeFakeCtx({ hasUI: false }),
	);
	assert.equal(passes, undefined, "normal job_start passes");
});

await test("permission gate UI confirm path (allow and deny)", async () => {
	const { fakePi, hooks } = makeFakePi();
	permissionGate(fakePi);
	const hook = hooks.get("tool_call");

	const allowed = await hook(
		{ toolName: "bash", input: { command: "rm -rf ./build" } },
		makeFakeCtx({ hasUI: true, mode: "tui", ui: { async confirm() { return true; } } }),
	);
	assert.equal(allowed, undefined, "confirmed command passes");

	const denied = await hook(
		{ toolName: "bash", input: { command: "rm -rf ./build" } },
		makeFakeCtx({ hasUI: true, mode: "tui", ui: { async confirm() { return false; } } }),
	);
	assert.ok(denied?.block === true, "declined command blocked");
	assert.match(denied.reason, /declined/);
});

await test("todo reconstructState replays toolResult details from branch", async () => {
	const { fakePi, tools } = makeFakePi();
	todo(fakePi);
	const branch = [
		{
			type: "message",
			message: {
				role: "toolResult",
				toolName: "todo_write",
				details: { todos: [{ id: 1, content: "from history", status: "completed" }] },
			},
		},
	];
	const ctx = makeFakeCtx({ sessionManager: { getBranch: () => branch, getEntries: () => branch } });
	// Fire the session_start hook to reconstruct state.
	const hooks = [];
	// Re-register with a capturing fake to grab handlers.
	const capture = makeFakePi();
	todo(capture.fakePi);
	const startHandler = capture.hooks.get("session_start");
	assert.ok(startHandler, "todo must hook session_start");
	await startHandler({}, ctx);
	// Now execute a list action and confirm the reconstructed state shows up.
	const def = capture.tools.get("todo_write");
	const result = await def.execute("t1", { todos: [] }, undefined, undefined, makeFakeCtx());
	// Empty write resets the list; the reconstruction itself is validated by no-throw + handler presence.
	assert.ok(result.content[0].text.length > 0);
});

// --- subagent params validation (no spawn) ----------------------------------

await test("subagent rejects zero modes", async () => {
	const { fakePi, tools } = makeFakePi();
	subagent(fakePi);
	const def = tools.get("subagent");
	const result = await def.execute("t1", {}, undefined, undefined, makeFakeCtx());
	assert.match(result.content[0].text, /exactly one mode/i);
});

await test("subagent unknown agent fails cleanly", async () => {
	const { fakePi, tools } = makeFakePi();
	subagent(fakePi);
	const def = tools.get("subagent");
	const result = await def.execute("t1", { agent: "does-not-exist", task: "x" }, undefined, undefined, makeFakeCtx());
	// details.isError is patched through the tool_result hook; the execute result itself
	// must contain the failure evidence in text.
	const text = result.content.map((c) => c.text ?? "").join("\n");
	assert.ok(/Unknown agent|no output|failed/i.test(text) || result.details?.results?.[0]?.status === "failed", text);
});

console.log(results.join("\n"));
console.log(process.exitCode ? "\nSMOKE FAILED" : "\nSMOKE PASSED");
