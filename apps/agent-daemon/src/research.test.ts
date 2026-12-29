import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { type FauxResponseFactory, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { InboxDoc } from "@earendil-works/pi-durable";
import { startDaemon } from "./daemon.ts";

const toolNames = (request: TranscriptContext) =>
	request.messages.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : [])).map((tool) => tool.name).sort();
const isResearcher = (request: TranscriptContext) => !toolNames(request).includes("research");

/** 主会话委派一次调研；`researcher` 回答子会话的请求 */
async function start(t: TestContext, researcher: FauxResponseFactory) {
	const home = mkdtempSync(join(tmpdir(), "agent-research-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	writeFileSync(join(home, "suite.yaml"), "model: { provider: faux, modelId: faux-1 }\n");
	const requests: TranscriptContext[] = [];
	const faux = fauxProvider();
	const respond: FauxResponseFactory = async (request, ...rest) => {
		requests.push(request);
		if (isResearcher(request)) return researcher(request, ...rest);
		const last = request.messages.at(-1)!;
		if (last.role === "user" && JSON.stringify(last.content).includes("wait")) return hang(request, ...rest);
		if (last.role === "user" && JSON.stringify(last.content).includes("look it up")) return fauxAssistantMessage([fauxToolCall("research", { question: "What is Pi?" })], { stopReason: "toolUse" });
		return fauxAssistantMessage("ok");
	};
	faux.setResponses(Array(20).fill(respond));
	const models = createModels();
	models.setProvider(faux.provider);
	const { harness, root } = await startDaemon({ home, models });
	t.after(() => harness.close(context));
	await (await root.submit({ type: "input", content: "look it up" }, context)).wait(context);
	const task = async () => (await harness.inspect(context)).tasks.find((task) => task.record.kind === "suite.research")?.record;
	const transcript = async () => (await root.entries({ order: "ascending" }, 50, undefined, context)).items.filter((entry) => entry.kind !== "pi.system");
	const killSwitch = () => writeFileSync(join(home, ".killswitch"), "");
	return { harness, root, requests, task, transcript, killSwitch };
}

/** 直到请求被中止才结束 */
const hang: FauxResponseFactory = (_request, options) => new Promise((_resolve, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));

const until = async (done: () => unknown) => {
	const end = Date.now() + 3_000; // 自己先放弃，否则用例超时后还在等，测试进程不退出
	while (!(await done())) {
		assert.ok(Date.now() < end, `still waiting for ${done}`);
		await sleep(10);
	}
};

test("research runs in its own conversation with only the web tools, and its findings come back as their own kind", { timeout: 20_000 }, async (t) => {
	const { requests, task, transcript, root } = await start(t, () => fauxAssistantMessage("Pi is a runtime. https://example.com"));
	await until(async () => (await task()) === undefined);
	await root.waitForIdle(context);
	assert.deepEqual(toolNames(requests.find(isResearcher)!), ["web_fetch"]);

	const entries = await transcript();
	assert.deepEqual(entries.map((entry) => entry.kind), ["pi.user", "pi.assistant", "pi.tool-result", "pi.assistant", "suite.research", "pi.assistant"]);
	assert.match(JSON.stringify(entries[4].model), /What is Pi\?.*Pi is a runtime\. https:\/\/example\.com/);
});

test("stopping the main conversation loses neither the research nor findings that were waiting for it", { timeout: 20_000 }, async (t) => {
	let release!: () => void;
	const released = new Promise<void>((resolve) => (release = resolve));
	const { harness, root, task, transcript } = await start(t, async () => (await released, fauxAssistantMessage("found")));

	await root.submit({ type: "input", content: "wait" }, context);
	await root.abort(context);
	await root.waitForIdle(context); // 调研进行中，主会话照常空闲
	assert.ok(await task());

	await root.submit({ type: "input", content: "wait" }, context);
	release();
	await until(async () => (await harness.snapshot(InboxDoc, root.id, context))?.items.length);
	await root.abort(context);
	await (await root.submit({ type: "input", content: "hello" }, context)).wait(context);
	assert.deepEqual((await transcript()).slice(-4).map((entry) => entry.kind), ["suite.research", "pi.assistant", "pi.user", "pi.assistant"]);
});

// 急停两种都会用到：abortTask() 停运行中的任务，abort() 停正在生成的子会话，而那时持有它的任务在休眠
for (const what of ["task", "conversation"] as const)
	test(`stopping the research ${what} leaves a note and starts nothing`, { timeout: 20_000 }, async (t) => {
		const { harness, root, requests, task, transcript, killSwitch } = await start(t, hang);
		await until(() => requests.some(isResearcher));
		const { id } = (await task())!;
		killSwitch();
		if (what === "task") await harness.abortTask(id, context);
		else {
			const running = (await harness.inspect(context)).tasks.find(({ record }) => record.conversationId !== root.id)!;
			await (await harness.conversation(running.record.conversationId, context))!.abort(context);
		}
		await harness.waitForTask(id, context);
		await root.waitForIdle(context);
		const last = (await transcript()).at(-1)!;
		assert.equal(last.kind, "suite.research");
		assert.match(JSON.stringify(last.model), /stopped before it finished/);
	});

// 急停停下所有任务和会话，先后不定；另一份调研的结论此时可能正排着队
for (const first of ["task", "conversation"] as const)
	test(`stopping a research does not start a run for findings already queued (${first} stopped first)`, { timeout: 20_000 }, async (t) => {
		let release!: () => void;
		const released = new Promise<void>((resolve) => (release = resolve));
		let asked = 0;
		const { harness, root, requests, task, killSwitch } = await start(t, async (...args) => (asked++ ? hang(...args) : (await released, fauxAssistantMessage("found"))));
		await until(() => asked === 1);
		await (await root.submit({ type: "input", content: "look it up" }, context)).wait(context);
		await until(() => asked === 2);
		await root.submit({ type: "input", content: "wait" }, context);
		release();
		await until(async () => (await harness.snapshot(InboxDoc, root.id, context))?.items.length);

		const { id } = (await task())!;
		const before = requests.length;
		killSwitch();
		if (first === "conversation") await root.abort(context);
		await harness.abortTask(id, context);
		await harness.waitForTask(id, context);
		if (first === "task") await root.abort(context);
		await root.waitForIdle(context);
		assert.equal(requests.length, before);

		await (await root.submit({ type: "input", content: "hello" }, context)).wait(context);
		const seen = JSON.stringify(requests.at(-1)!.messages);
		assert.match(seen, /found/);
		assert.match(seen, /stopped before it finished/);
	});

test("a research that fails says so", { timeout: 20_000 }, async (t) => {
	const { task, transcript, root } = await start(t, () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid api key" }));
	await until(async () => (await task()) === undefined);
	await root.waitForIdle(context);
	assert.match(JSON.stringify((await transcript()).find((entry) => entry.kind === "suite.research")!.model), /failed: model_error.*invalid api key/);
});
