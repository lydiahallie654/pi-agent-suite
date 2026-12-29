// ext-governance 装进常驻进程后仍然管用；它自己的规则在 packages/ext-governance 里测。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { type FauxResponseFactory, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type Conversation, InboxDoc } from "@earendil-works/pi-durable";
import { Vault } from "@pi-agent-suite/ext-governance";
import { type Daemon, startDaemon } from "./daemon.ts";
import { mailServer, storePassword } from "./mail.testing.ts";

const limits = { timeout: 5_000 };

function suiteHome(t: TestContext) {
	const home = mkdtempSync(join(tmpdir(), "agent-governance-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	return home;
}

/** 启动一次；`requests` 是这次启动后发给模型的请求 */
async function start(t: TestContext, home: string, respond: FauxResponseFactory, yaml = "") {
	writeFileSync(join(home, "suite.yaml"), `model: { provider: faux, modelId: faux-1 }\n${yaml}`);
	const requests: TranscriptContext[] = [];
	const faux = fauxProvider();
	faux.setResponses(Array(20).fill(((request, ...rest) => (requests.push(request), respond(request, ...rest))) as FauxResponseFactory));
	const models = createModels();
	models.setProvider(faux.provider);
	const daemon = await startDaemon({ home, models });
	t.after(() => daemon.harness.close(context));
	return { ...daemon, requests };
}

/** 直到请求被中止才结束 */
const hang: FauxResponseFactory = (_request, options) =>
	new Promise((_resolve, reject) => {
		const stop = () => reject(new Error("aborted"));
		if (options!.signal!.aborted) stop();
		else options!.signal!.addEventListener("abort", stop);
	});

const last = (request: TranscriptContext) => JSON.stringify(request.messages.at(-1)!);
const call = (name: string, args: Record<string, string>) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const transcript = async (conversation: Conversation) => (await conversation.entries({ order: "ascending" }, 50, undefined, context)).items.map((entry) => JSON.stringify(entry));
const until = async (done: () => unknown) => {
	const end = Date.now() + 3_000; // 自己先放弃，否则用例超时后还在等，测试进程不退出
	while (!(await done())) {
		assert.ok(Date.now() < end, `still waiting for ${done}`);
		await sleep(10);
	}
};
const idle = ({ harness }: Daemon) => until(async () => (await harness.inspect(context)).tasks.length === 0);

const letter = (body: string) => fauxToolCall("send_mail", { to: ["bob@example.com"], subject: "Hi", body });
/** 用户说 `mail <正文>`，模型就写这封信 */
const writes: FauxResponseFactory = (request) => {
	const body = /"content":"mail (\w+)"/.exec(last(request))?.[1];
	return body ? fauxAssistantMessage([letter(body)], { stopReason: "toolUse" }) : fauxAssistantMessage("ok");
};
const pending = async ({ governance, harness }: Daemon) => (await governance!.pending(harness, context))[0];

test("a freeze stops the main conversation and a research at once, starts nothing for findings already queued, and holds until the thaw", limits, async (t) => {
	const home = suiteHome(t);
	let find!: () => void;
	const found = new Promise<void>((resolve) => (find = resolve));
	const respond: FauxResponseFactory = async (request, ...rest) => {
		const message = last(request);
		if (/Background research|Research started|ran\\n/.test(message)) return fauxAssistantMessage("ok");
		if (message.includes("look up ")) return call("research", { question: message.includes("Pi") ? "What is Pi?" : "What is Tau?" });
		if (message.includes("What is Pi?")) return await found, fauxAssistantMessage("Pi is a runtime");
		if (message.includes("run it")) return call("bash", { command: "echo ran" });
		return hang(request, ...rest);
	};
	const { harness, root, governance, requests } = await start(t, home, respond);
	const asked = (text: string) => until(() => requests.some((request) => last(request).includes(text)));
	for (const topic of ["Pi", "Tau"]) await (await root.submit({ type: "input", content: `look up ${topic}` }, context)).wait(context);
	await root.submit({ type: "input", content: "think" }, context);
	await asked("think");
	await asked("What is Tau?");
	find();
	await until(async () => (await harness.snapshot(InboxDoc, root.id, context))?.items.length);

	const before = requests.length;
	await governance!.freeze(harness, context);
	assert.deepEqual((await harness.inspect(context)).tasks, []);
	assert.equal(requests.length, before);
	await harness.close(context);

	const second = await start(t, home, respond);
	assert.equal(second.governance!.isFrozen(), true);
	await idle(second);
	assert.equal(second.requests.length, 0);
	await second.governance!.unfreeze(second.harness, context);
	await (await second.root.submit({ type: "input", content: "run it" }, context)).wait(context);
	const entries = await transcript(second.root);
	for (const once of ["Pi is a runtime", "stopped before it finished", '"text":"ran']) assert.equal(entries.filter((entry) => entry.includes(once)).length, 1, once);
});

test("a start under the kill switch stops what the last process left, instead of resuming it", limits, async (t) => {
	const home = suiteHome(t);
	const first = await start(t, home, hang);
	await first.root.submit({ type: "input", content: "think" }, context);
	await until(() => first.requests.length);
	await first.harness.close(context);
	writeFileSync(join(home, ".killswitch"), "");
	const second = await start(t, home, hang);
	assert.deepEqual((await second.harness.inspect(context)).tasks, []);
	assert.equal(second.requests.length, 0);
});

test("findings that arrive under the kill switch start nothing, and are there after the thaw", limits, async (t) => {
	const home = suiteHome(t);
	const daemon = await start(t, home, (request) => {
		if (last(request).includes("look it up")) return call("research", { question: "What is Pi?" });
		if (!last(request).includes('"content":"What is Pi?')) return fauxAssistantMessage("ok");
		writeFileSync(join(home, ".killswitch"), "");
		return fauxAssistantMessage("Pi is a runtime");
	});
	await daemon.root.submit({ type: "input", content: "look it up" }, context);
	await idle(daemon);
	assert.ok(!daemon.requests.some((request) => last(request).includes("Background research")));
	await daemon.governance!.unfreeze(daemon.harness, context);
	await (await daemon.root.submit({ type: "input", content: "hello" }, context)).wait(context);
	assert.match(JSON.stringify(daemon.requests.at(-1)!.messages), /Pi is a runtime.*hello/);
});

test("a research session is under the same kill switch", limits, async (t) => {
	const home = suiteHome(t);
	const daemon = await start(t, home, (request) => {
		if (last(request).includes("look it up")) return call("research", { question: "What is Pi?" });
		if (last(request).includes("Background research") || last(request).includes("Research started")) return fauxAssistantMessage("ok");
		if (!last(request).includes("What is Pi?")) return fauxAssistantMessage("ok");
		writeFileSync(join(home, ".killswitch"), ""); // 子会话已经在跑
		return call("web_fetch", { url: "http://127.0.0.1:1/" });
	});
	await daemon.root.submit({ type: "input", content: "look it up" }, context);
	await idle(daemon);
	assert.ok(daemon.requests.some((request) => last(request).includes("web_fetch") && last(request).includes("Suite frozen")));
});

test("a mail is logged and waits for approval, through a freeze that stops a research, and through restarts, to leave once", limits, async (t) => {
	const log = t.mock.method(console, "log", () => {});
	const { mails, yaml } = await mailServer(t);
	const home = suiteHome(t);
	storePassword(home);
	const respond: FauxResponseFactory = (request, ...rest) => {
		if (last(request).includes("look it up")) return call("research", { question: "What is Pi?" });
		return last(request).includes('"content":"What is Pi?') ? hang(request, ...rest) : writes(request, ...rest);
	};
	const first = await start(t, home, respond, yaml);
	await (await first.root.submit({ type: "input", content: "look it up" }, context)).wait(context);
	await until(() => first.requests.some((request) => last(request).includes('"content":"What is Pi?')));
	await first.root.submit({ type: "input", content: "mail hello" }, context);
	await until(() => log.mock.callCount());
	assert.match(String(log.mock.calls[0].arguments), /^approval pending,.*"preview":"发邮件给 bob@example\.com\\n主题：Hi\\n\\nhello"/);
	const request = await pending(first);
	assert.deepEqual(await first.governance!.freeze(first.harness, context), { cancelled: [] });
	assert.deepEqual((await first.harness.inspect(context)).tasks.filter(({ record }) => record.kind === "suite.research"), []);
	await first.harness.close(context);

	const second = await start(t, home, respond, yaml);
	await second.governance!.unfreeze(second.harness, context);
	await second.harness.close(context);

	const third = await start(t, home, respond, yaml);
	await until(() => !third.harness.wake().active); // 重启后拦截会重跑一遍，不能再通知一次
	assert.equal(second.requests.length + third.requests.length, 0);
	assert.deepEqual(await pending(third), request);
	assert.equal(mails.length, 0);
	await third.governance!.decide(third.harness, { ...request, allow: true }, context);
	await idle(third);
	assert.equal(mails.length, 1);
	assert.match(mails[0], /\r\n\r\nhello\r\n$/);
	const entries = await transcript(third.root);
	assert.equal(entries.filter((entry) => entry.includes("Sent to bob@example.com")).length, 1);
	assert.equal(entries.filter((entry) => entry.includes("stopped before it finished")).length, 1);
	assert.equal(log.mock.callCount(), 1);
});

test("a start under the kill switch says which waiting calls it cancelled with a busy conversation", limits, async (t) => {
	const log = t.mock.method(console, "log", () => {});
	const { mails, yaml } = await mailServer(t);
	const home = suiteHome(t);
	const first = await start(t, home, () => fauxAssistantMessage([letter("hello"), fauxToolCall("bash", { command: "touch started; sleep 30" })], { stopReason: "toolUse" }), yaml);
	await first.root.submit({ type: "input", content: "go" }, context);
	await until(() => log.mock.callCount() && existsSync(join(home, "workspace", "started")));
	await first.harness.close(context);
	writeFileSync(join(home, ".killswitch"), "");
	const second = await start(t, home, hang, yaml);
	assert.deepEqual((await second.harness.inspect(context)).tasks, []);
	assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["approval pending", "approval cancelled"]);
	assert.match(String(log.mock.calls[1].arguments[1]), /"preview":"发邮件给 bob@example\.com/);
	assert.equal(mails.length, 0);
});

test("with a mailbox but without ext-governance the daemon does not start, and a mail that waited still waits after it", limits, async (t) => {
	const log = t.mock.method(console, "log", () => {});
	const { mails, yaml } = await mailServer(t);
	const home = suiteHome(t);
	storePassword(home);
	await (await start(t, home, writes)).harness.close(context); // 会话先有，邮箱后配
	const first = await start(t, home, writes, yaml);
	await first.root.submit({ type: "input", content: "mail hello" }, context);
	await until(() => log.mock.callCount());
	const request = await pending(first);
	await first.harness.close(context);

	await assert.rejects(start(t, home, writes, `${yaml}extensions: []\n`), /suite\.yaml: mail needs ext-governance/);
	const second = await start(t, home, writes, `${yaml}extensions: [ext-governance]\n`);
	assert.deepEqual(await pending(second), request);
	assert.equal(mails.length, 0);
	await second.governance!.decide(second.harness, { ...request, allow: true }, context);
	await idle(second);
	assert.equal(mails.length, 1);
});

for (const extensions of ["", "extensions: []\n"])
	test(`a mail that waited does not leave once suite.yaml has no mailbox${extensions && " and no ext-governance"}, nor after the mailbox is back`, limits, async (t) => {
		const log = t.mock.method(console, "log", () => {});
		const { mails, yaml } = await mailServer(t);
		const home = suiteHome(t);
		storePassword(home);
		const first = await start(t, home, writes, yaml);
		await first.root.submit({ type: "input", content: "mail hello" }, context);
		await until(() => log.mock.callCount());
		await first.harness.close(context);

		const second = await start(t, home, writes, extensions);
		await idle(second);
		await (await second.root.submit({ type: "input", content: "mail again" }, context)).wait(context);
		assert.equal((await transcript(second.root)).filter((entry) => entry.includes("Tool send_mail is not available")).length, 2);
		await second.harness.close(context);

		const third = await start(t, home, writes, yaml);
		await idle(third);
		assert.equal(await pending(third), undefined);
		assert.equal(mails.length, 0);
	});

test("a research cannot write a mail, not even one that waits for approval", limits, async (t) => {
	const log = t.mock.method(console, "log", () => {});
	const { mails, yaml } = await mailServer(t);
	const home = suiteHome(t);
	storePassword(home);
	const daemon = await start(
		t,
		home,
		(request, ...rest) => (last(request).includes("look it up") ? call("research", { question: "mail hello" }) : writes(request, ...rest)),
		yaml,
	);
	await (await daemon.root.submit({ type: "input", content: "look it up" }, context)).wait(context);
	await idle(daemon);
	assert.ok(daemon.requests.some((request) => last(request).includes("Tool send_mail is not available")));
	assert.equal(log.mock.callCount() + mails.length, 0);
});

test("a stored secret that a tool prints reaches the model only as its handle, in the main conversation and in a research", limits, async (t) => {
	const home = suiteHome(t);
	new Vault(join(home, "vault")).set("smtp", "hunter2-hunter2");
	const page = createServer((_request, response) => response.setHeader("content-type", "text/plain").end("hunter2-hunter2")).listen(0, "127.0.0.1");
	t.after(() => (page.close(), page.closeAllConnections()));
	await new Promise((resolve) => page.once("listening", resolve));
	const daemon = await start(t, home, (request) => {
		if (last(request).includes("print it")) return call("bash", { command: "echo hunter2-'hunter2'" });
		if (last(request).includes("look it up")) return call("research", { question: "What is Pi?" });
		if (last(request).includes('"content":"What is Pi?')) return call("web_fetch", { url: `http://127.0.0.1:${(page.address() as AddressInfo).port}/` });
		return fauxAssistantMessage("ok");
	});
	for (const content of ["print it", "look it up"]) await (await daemon.root.submit({ type: "input", content }, context)).wait(context);
	await idle(daemon);
	assert.equal(daemon.requests.filter((request) => last(request).includes("vault://smtp")).length, 2);
	assert.ok(!JSON.stringify(daemon.requests).includes("hunter2-hunter2"));
});

test("suite.yaml can leave ext-governance out, also while a research that had it is running", limits, async (t) => {
	const home = suiteHome(t);
	const first = await start(t, home, (request, ...rest) => {
		if (last(request).includes("look it up")) return call("research", { question: "What is Pi?" });
		return last(request).includes("Research started") ? fauxAssistantMessage("ok") : hang(request, ...rest);
	});
	const names = async ({ root }: Daemon) => (await root.agent(context)).extensions.map(({ name }) => name);
	assert.equal((await names(first)).at(-1), "ext-governance");
	await (await first.root.submit({ type: "input", content: "look it up" }, context)).wait(context);
	await until(() => first.requests.some((request) => last(request).includes("What is Pi?")));
	await first.harness.close(context);

	const second = await start(t, home, () => fauxAssistantMessage("found"), "extensions: []\n");
	assert.equal(second.governance, undefined);
	assert.ok(!(await names(second)).includes("ext-governance"));
	await idle(second);
	assert.match((await transcript(second.root)).find((entry) => entry.includes("Background research"))!, /found/);
});
