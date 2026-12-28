import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { startDaemon } from "./daemon.ts";

function suiteHome(t: TestContext, yaml: string) {
	const home = mkdtempSync(join(tmpdir(), "agent-daemon-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	writeFileSync(join(home, "suite.yaml"), yaml);
	return home;
}

const fauxYaml = "model: { provider: faux, modelId: faux-1 }\n";

function fauxModels(responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0]) {
	const faux = fauxProvider();
	faux.setResponses(responses);
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

test("the main conversation has the file, web and research tools, and works in the workspace", async (t) => {
	const home = suiteHome(t, fauxYaml);
	const models = fauxModels([
		fauxAssistantMessage([fauxToolCall("bash", { command: "echo hi > note.txt" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	const { harness, root } = await startDaemon({ home, models });
	t.after(() => harness.close(context));

	assert.deepEqual((await root.agent(context)).tools.map((tool) => tool.name).sort(), ["bash", "edit", "read", "research", "web_fetch", "write"]);
	const settled = await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
	assert.equal(settled.status, "done");
	assert.equal(readFileSync(join(home, "workspace", "note.txt"), "utf8"), "hi\n");
});

test("a model nobody provides stops the start", async (t) => {
	const home = suiteHome(t, "model: { provider: faux, modelId: nope }\n");
	await assert.rejects(startDaemon({ home, models: fauxModels([]) }), /faux\/nope/);
});

test("web_search exists only when suite.yaml asks for it, and then needs its key", async (t) => {
	const start = async (yaml: string) => {
		const { harness, root } = await startDaemon({ home: suiteHome(t, yaml), models: fauxModels([]) });
		t.after(() => harness.close(context));
		return (await root.agent(context)).tools.map((tool) => tool.name);
	};
	delete process.env.TAVILY_API_KEY;
	t.after(() => delete process.env.TAVILY_API_KEY);
	await assert.rejects(start(`${fauxYaml}search: tavily\n`), /TAVILY_API_KEY/);
	process.env.TAVILY_API_KEY = "tvly-test";
	assert.ok((await start(`${fauxYaml}search: tavily\n`)).includes("web_search"));
	assert.ok(!(await start(fauxYaml)).includes("web_search")); // 有 key 也要写了才开
});

test("the model can read a long page to its end, whether it is one line or thousands", async (t) => {
	const page = "长".repeat(30_000) + "x\n".repeat(15_000) + "end";
	const server = createServer((_request, response) => void response.setHeader("content-type", "text/plain").end(page)).listen(0, "127.0.0.1");
	t.after(() => server.close());
	await once(server, "listening");
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	const read = (offset?: number) => fauxAssistantMessage([fauxToolCall("web_fetch", { url, ...(offset && { offset }) })], { stopReason: "toolUse" });
	const { harness, root } = await startDaemon({ home: suiteHome(t, fauxYaml), models: fauxModels([read(), read(30_000), read(60_000), fauxAssistantMessage("done")]) });
	t.after(() => harness.close(context));
	await (await root.submit({ type: "input", content: "go" }, context)).wait(context);

	const { items } = await root.entries({ order: "ascending" }, 50, undefined, context);
	const results = items.filter((entry) => entry.kind === "pi.tool-result").map((entry) => (entry.model![0] as ToolResultMessage).content);
	assert.deepEqual(results, [
		[{ type: "text", text: `200 ${url}\n\n${"长".repeat(30_000)}\n\n[30003 more characters; read on with offset 30000]` }],
		[{ type: "text", text: `200 ${url}\n\n${"x\n".repeat(15_000)}\n\n[3 more characters; read on with offset 60000]` }],
		[{ type: "text", text: `200 ${url}\n\nend` }],
	]);
});

test("a restart keeps the conversation and follows a changed model", async (t) => {
	const home = suiteHome(t, fauxYaml);
	const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "other" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const first = await startDaemon({ home, models });
	await first.harness.close(context);
	writeFileSync(join(home, "suite.yaml"), "model: { provider: faux, modelId: other }\n");
	const second = await startDaemon({ home, models });
	t.after(() => second.harness.close(context));
	assert.equal(second.root.id, first.root.id);
	assert.deepEqual((await second.root.agent(context)).model, { provider: "faux", modelId: "other" });
});

/** 一个进程停在途中被 SIGKILL，下一个进程只启动、不提交输入；返回它跑完后的主会话 */
async function killAndResume(t: TestContext, scenario: "bash" | "web_fetch" | "research", url = "", hanging?: Promise<unknown>) {
	const home = suiteHome(t, fauxYaml);
	const start = (mode: string) => {
		const child = fork(new URL("daemon.child.ts", import.meta.url), [scenario, mode, home, url]);
		t.after(() => child.kill("SIGKILL"));
		return child;
	};
	const first = start("hang");
	await (hanging ?? once(first, "message"));
	first.kill("SIGKILL");
	await once(first, "exit");
	return (await once(start("resume"), "message"))[0] as { kind: string; json: string }[];
}

test("after SIGKILL in the middle of a tool call, a restart finishes the run and tells the model about the interruption", { timeout: 60_000 }, async (t) => {
	const [, result, answer] = (await killAndResume(t, "bash")).slice(-3);
	assert.match(result.json, /"interrupted"/); // bash 不可重放，不能悄悄重跑
	assert.match(answer.json, /"answered"/);
});

test("after SIGKILL in the middle of reading a page, a restart reads it again", { timeout: 60_000 }, async (t) => {
	let reached!: () => void;
	const hanging = new Promise<void>((resolve) => (reached = resolve));
	let requests = 0;
	const server = createServer((_request, response) => void (requests++ ? response.setHeader("content-type", "text/plain").end("read after the restart") : reached())).listen(0, "127.0.0.1");
	t.after(() => server.close());
	await once(server, "listening");
	const entries = await killAndResume(t, "web_fetch", `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, hanging);
	assert.match(entries.at(-2)!.json, /read after the restart/);
});

test("after SIGKILL in the middle of a research whose tool call had not settled, a restart finishes that research and reports once", { timeout: 60_000 }, async (t) => {
	const entries = await killAndResume(t, "research");
	assert.match(entries.find((entry) => entry.kind === "pi.tool-result")!.json, /Research started/); // 不能说成中断，否则模型会再委派一次
	assert.match(entries.at(-2)!.json, /found after the restart/);
	assert.equal(entries.filter((entry) => entry.kind === "suite.research").length, 1);
});

test("the real entry point stays up while idle and stops cleanly on SIGTERM", { timeout: 60_000 }, async (t) => {
	const user = mkdtempSync(join(tmpdir(), "agent-daemon-home-"));
	t.after(() => rmSync(user, { recursive: true, force: true }));
	mkdirSync(join(user, ".pi-agent-suite"));
	writeFileSync(join(user, ".pi-agent-suite", "suite.yaml"), "model: { provider: anthropic, modelId: claude-opus-5-6 }\n");
	const daemon = spawn(process.execPath, [new URL("main.ts", import.meta.url).pathname], {
		env: { ...process.env, HOME: user },
		stdio: ["ignore", "pipe", "inherit"],
	});
	t.after(() => daemon.kill("SIGKILL"));
	assert.match(String((await once(daemon.stdout, "data"))[0]), /ready/);
	const exit = once(daemon, "exit");
	assert.equal(await Promise.race([exit, new Promise((resolve) => setTimeout(resolve, 500, "still up"))]), "still up");
	daemon.kill("SIGTERM");
	assert.deepEqual(await exit, [0, null]);
});
