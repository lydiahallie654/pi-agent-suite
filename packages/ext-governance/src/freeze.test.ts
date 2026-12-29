import assert from "node:assert/strict";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTask, defineTool, hook, ToolTask } from "@earendil-works/pi-durable";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import type { ApprovalRequest } from "./index.ts";
import { temporary, test } from "./test-case.ts";
import type { Opened } from "./test-harness.ts";
import { answers, append, calls, context, eventually, lines, open, Reporter, sendTool, waiting } from "./test-harness.ts";

const stopped = (signal: AbortSignal) => new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
const failure = fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded" });

/** A model that never answers. */
const never: FauxResponseStep = (_request, options) => new Promise((_resolve, reject) => options!.signal!.addEventListener("abort", () => reject(new Error("stopped"))));

const HOUR = 60 * 60 * 1000;

/** `work` runs until it is stopped, `schedule` sleeps until tomorrow. With `above`, that many tasks above it wait for it. */
const Background = defineTask<{ what: "work" | "schedule"; above?: number }, { phase: "run" }, null>({
	name: "test.background",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: {
		run: async (task, runtime, ctx) => {
			const { what, above = 0 } = task.input;
			if (above === 0) return what === "work" ? stopped(runtime.signal) : runtime.sleepUntil(runtime.now() + 24 * HOUR, { phase: "run" }, ctx);
			await runtime.commit(async (tx) => {
				const on = await tx.createTask(Background, { what, above: above - 1 }, { ownership: { kind: "task", taskId: task.id } });
				return { status: "waiting", on: [on], policy: "allSettled", checkpoint: { phase: "run" } };
			}, ctx);
		},
	},
	abort: async (_task, runtime, ctx) => {
		await new Promise((resolve) => setTimeout(resolve, 50));
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
	},
});

const extensions = (home: string) => [
	defineExtension({
		name: "working",
		tasks: [Background, Reporter],
		tools: [
			sendTool(home),
			defineTool({
				name: "work",
				description: "Work until stopped",
				parameters: { type: "object" },
				execute: async (_args, api, ctx) => {
					api.diagnostic({ severity: "info", message: "Working" });
					append(home, "work", "started");
					await stopped(ctx.abortSignal!);
					append(home, "work", "stopped");
					return {};
				},
			}),
		],
	}),
];

/** Asks for approval, and works meanwhile. */
const both = (work = "work") => fauxAssistantMessage([...(calls(work, {}) as any).content, ...(calls("send", { to: "ann" }) as any).content], { stopReason: "toolUse" });

test("a freeze stops what runs, and keeps the calls that only wait for approval", async (t) => {
	const home = temporary(t);
	// One conversation at a time takes its answers from this list.
	const script = calls("codemode", { code: `// @options: {"timeout_ms": 3600000}\nawait tools.send({ to: "bob" });` });
	const opened = await open(home, [script, both(), never, failure], extensions(home));
	const { harness, governance, root } = opened;
	const more = async () => {
		const conversation = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: (await root.agent(context)).model! } }, context);
		await conversation.submit({ type: "input", content: "go" }, context);
		return conversation;
	};
	const states = async () => (await harness.inspect(context)).tasks.map(({ record }) => ({ ...record, status: record.state.status }));
	const inState = (id: number, kind: string, status: string) => eventually(async () => (await states()).some((task) => task.conversationId === id && task.kind === kind && task.status === status) || undefined);

	await opened.go();
	const bob = await waiting(opened);
	const working = await more();
	await eventually(async () => (await governance.pending(harness, context)).length === 2 && lines(home, "work").length === 1 || undefined);
	const generating = await more();
	await inState(generating.id, "pi.generation", "running");
	const kept = await generating.commit((tx) => tx.createTask(Background, { what: "schedule" }, { ownership: { kind: "conversation" }, background: true }), context);
	const retrying = await more();
	await inState(retrying.id, "pi.generation", "sleeping");
	const sleeping = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: (await root.agent(context)).model! } }, context);
	await sleeping.commit((tx) => tx.createTask(Background, { what: "schedule" }, { ownership: { kind: "conversation" } }), context);
	await inState(sleeping.id, "test.background", "sleeping");
	const inputs = [{ what: "work" }, { what: "work", above: 2 }, { what: "schedule" }, { what: "schedule", above: 1 }] as const;
	await root.commit(async (tx) => void (await Promise.all(inputs.map((input) => tx.createTask(Background, input, { ownership: { kind: "conversation" }, background: true })))), context);
	const background = async () => (await states()).filter(({ kind, conversationId }) => kind === "test.background" && conversationId === root.id).map(({ input, status }) => `${(input as any).what} ${status}`).sort();
	await eventually(async () => (await background()).filter((task) => !task.endsWith("pending")).length === 7 || undefined);
	assert.deepEqual(await background(), ["schedule sleeping", "schedule sleeping", "schedule waiting", "work running", "work running", "work waiting", "work waiting"]);

	const { cancelled } = await governance.freeze(harness, context);
	assert.deepEqual(cancelled.map(({ preview }) => preview), ["Send a message to ann"]);
	assert.equal(governance.isFrozen(), true);
	assert.deepEqual(lines(home, "work"), ["started", "stopped"]);
	const left = await states();
	const stopped = [working, generating, retrying, sleeping].map(({ id }) => id);
	assert.deepEqual(left.filter(({ conversationId }) => stopped.includes(conversationId)).map(({ id }) => id), [kept]);
	assert.deepEqual(await background(), ["schedule sleeping", "schedule sleeping", "schedule waiting"]);
	assert.deepEqual(await governance.pending(harness, context), [bob]);

	// Nothing new runs, whatever its level, and an approval has to wait for the thaw.
	assert.equal(await governance.decide(harness, { ...bob, allow: true }, context), "frozen");
	await harness.close(context);
});

test("a freeze tells everything to stop before it waits for anything to stop", async (t) => {
	const home = temporary(t);
	let told = 0;
	let release = () => {};
	const released = new Promise<void>((resolve) => (release = resolve));
	const hold = async (signal: AbortSignal) => {
		await stopped(signal);
		told++;
		await released;
	};
	const holding = defineTool({ name: "hold", description: "Take long to stop", parameters: { type: "object" }, execute: async (_args, _api, ctx) => (append(home, "held", "tool"), await hold(ctx.abortSignal!), {}) });
	const Holding = defineTask<{}, { phase: "run" }, null>({
		name: "test.holding",
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: { run: async (_task, runtime) => (append(home, "held", "task"), hold(runtime.signal)) },
		abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
	});
	const { harness, governance, root } = await open(home, [calls("hold", {}), calls("hold", {})], [defineExtension({ name: "holding", tools: [holding], tasks: [Holding] })]);
	for (let count = 0; count < 2; count++) {
		const conversation = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: (await root.agent(context)).model! } }, context);
		await conversation.submit({ type: "input", content: "go" }, context);
		await root.commit((tx) => tx.createTask(Holding, {}, { ownership: { kind: "conversation" }, background: true }), context);
	}
	await eventually(() => lines(home, "held")[3]);
	// A thaw, too, may be waiting for something to stop.
	const slow = (await harness.inspect(context)).tasks.find(({ record }) => record.kind === "test.holding")!.record.id;
	const aborting = harness.abortTask(slow, context);
	await eventually(() => told === 1 || undefined);
	const thawing = governance.unfreeze(harness, context);

	const freezing = governance.freeze(harness, context);
	assert.equal(governance.isFrozen(), true, "on disk before anything else happens");
	await eventually(() => told === 4 || undefined);
	release();
	await Promise.all([freezing, thawing, aborting]);
	assert.deepEqual((await harness.inspect(context)).tasks, []);
	await harness.close(context);
});

test("a freeze stops a compaction that is about to retry", async (t) => {
	const home = temporary(t);
	// The second turn starts a compaction in the background, which gets the failure.
	const { harness, governance, root } = await open(home, [answers(), answers(), failure], []);
	await root.configure({ compaction: { keepRecentTokens: 1, backgroundTokens: 1_000_000 } }, context);
	for (const content of ["one", "two"]) await (await root.submit({ type: "input", content }, context)).wait(context);
	const left = async () => (await harness.inspect(context)).tasks.map(({ record }) => `${record.kind} ${record.state.status}`);
	await eventually(async () => (await left()).join() === "pi.compaction sleeping" || undefined);
	await governance.freeze(harness, context);
	assert.deepEqual(await left(), []);
	await harness.close(context);
});

test("a freeze stops an approved call that is being carried out", async (t) => {
	const home = temporary(t);
	const opened = await open(home, [calls("send", { to: "bob" })], [defineExtension({ name: "sending", tools: [sendTool(home, { then: stopped })] })]);
	const { harness, governance } = opened;
	await opened.go();
	await governance.decide(harness, { ...(await waiting(opened)), allow: true }, context);
	await eventually(() => lines(home, "sent")[0]);
	assert.deepEqual(await governance.pending(harness, context), []);
	assert.deepEqual(await governance.freeze(harness, context), { cancelled: [] });
	assert.deepEqual((await harness.inspect(context)).tasks, []);
	await harness.close(context);
});

for (const [who, ask] of [
	["the model", calls("send", { to: "bob" })],
	["a script", calls("codemode", { code: `await tools.send({ to: "bob" });` })],
] as const)
	for (const [what, stop] of [
		["the user", async ({ root }) => void (await root.abort(context))],
		["a freeze", async ({ harness, governance }) => void (await governance.freeze(harness, context))],
		["a freeze after a restart", async ({ harness }, home) => (writeFileSync(join(home, ".killswitch"), ""), harness.close(context))],
	] satisfies [string, (opened: Opened, home: string) => Promise<void>][])
		test(`when ${what} stops a call of ${who} that was sent, the model learns that it may have run`, async (t) => {
			const home = temporary(t);
			const sending = [defineExtension({ name: "sending", tools: [sendTool(home, { then: stopped })] })];
			const before = await open(home, [ask], sending);
			await before.go();
			await before.governance.decide(before.harness, { ...(await waiting(before)), allow: true }, context);
			await eventually(() => lines(home, "sent")[0]);
			await stop(before, home);
			await before.harness.close(context);

			let told = "";
			const after = await open(home, [answers((result) => (told = result))], sending);
			await after.governance.start(after.harness, context);
			await after.governance.unfreeze(after.harness, context);
			await (await after.go("request-2")).wait(context);
			assert.match(told, /was aborted and may have partially run/);
			assert.deepEqual(lines(home, "sent"), ["bob"]);
			await after.harness.close(context);
		});

test("when a script is stopped while its second call waits, the model learns that it may have run", async (t) => {
	const home = temporary(t);
	let told = "";
	const script = calls("codemode", { code: `await tools.send({ to: "bob" });\nawait tools.send({ to: "ann" });` });
	const opened = await open(home, [script, answers((result) => (told = result))], extensions(home));
	await opened.go();
	const bob = await waiting(opened);
	await opened.governance.decide(opened.harness, { ...bob, allow: true }, context);
	await eventually(async () => (await waiting(opened)).key !== bob.key || undefined);
	await opened.root.abort(context);
	await (await opened.go("request-2")).wait(context);
	assert.match(told, /was aborted and may have partially run/);
	assert.deepEqual(lines(home, "sent"), ["bob"]);
	await opened.harness.close(context);
});

test("a call that is stopped before it was approved has not run, whatever ran beside it, and the model is told so", async (t) => {
	const home = temporary(t);
	let told: string[] = [];
	const model: FauxResponseStep = ({ messages }) => {
		told = messages.filter(({ role }) => role === "toolResult").map(({ content }) => /Tool \w+ was[\w ]*/.exec(JSON.stringify(content))![0]);
		return fauxAssistantMessage("done");
	};
	const opened = await open(home, [both(), model], extensions(home));
	await opened.go();
	await eventually(async () => (await opened.governance.pending(opened.harness, context)).length + lines(home, "work").length === 2 || undefined);
	await opened.root.abort(context);
	await (await opened.go("request-2")).wait(context);
	assert.deepEqual(told, ["Tool work was aborted and may have partially run", "Tool send was aborted"]);
	await opened.harness.close(context);
});

test("a freeze keeps a call that the user is just being told of", async (t) => {
	const home = temporary(t);
	const told: ApprovalRequest[] = [];
	let arrive = () => {};
	const notify = (request: ApprovalRequest) => (told.push(request), new Promise<boolean>((resolve) => (arrive = () => resolve(true))));
	const opened = await open(home, [calls("send", { to: "bob" }), answers()], extensions(home), { notify });
	const { harness, governance } = opened;
	const submission = await opened.go();
	await eventually(() => told[0]);
	assert.deepEqual(await governance.freeze(harness, context), { cancelled: [] });
	assert.deepEqual(await governance.pending(harness, context), told);
	arrive();
	await governance.unfreeze(harness, context);
	assert.equal(await governance.decide(harness, { ...told[0]!, allow: true }, context), "delivered");
	await submission.wait(context);
	assert.deepEqual(lines(home, "sent"), ["bob"]);
	await harness.close(context);
});

test("a freeze cancels a script whose call the user is just being told of, and says so", async (t) => {
	const home = temporary(t);
	const told: ApprovalRequest[] = [];
	let arrive = () => {};
	const notify = (request: ApprovalRequest) => (told.push(request), new Promise<boolean>((resolve) => (arrive = () => resolve(true))));
	const opened = await open(home, [calls("codemode", { code: `await tools.send({ to: "bob" });` })], extensions(home), { notify });
	const { harness, governance } = opened;
	await opened.go();
	await eventually(() => told[0]);
	const freezing = governance.freeze(harness, context);
	await eventually(async () => (await harness.inspect(context)).tasks.every(({ record }) => record.abortRequested) || undefined);
	arrive();
	assert.deepEqual(await freezing, { cancelled: told });
	assert.deepEqual((await harness.inspect(context)).tasks, []);
	await harness.close(context);
});

test("a freeze also stops what the stopping itself starts, and what stopping that starts", async (t) => {
	const home = temporary(t);
	const { harness, governance, root } = await open(home, [calls("work", {}), never, never], extensions(home));
	const create = async () => harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: (await root.agent(context)).model! } }, context);
	const [first, second] = [await create(), await create()];
	const report = (input: { to: ConversationId; next?: TaskId }) => root.commit((tx) => tx.createTask(Reporter, input, { ownership: { kind: "conversation" }, background: true }), context);
	const reporter = await report({ to: second.id, next: await report({ to: root.id }) });
	await first.submit({ type: "input", content: "go", notify: { taskId: reporter, key: "ended" } }, context);
	await eventually(() => lines(home, "work")[0]);

	await governance.freeze(harness, context);
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.deepEqual((await harness.inspect(context)).tasks.map(({ record }) => record.kind), []);
	await harness.close(context);
});

test("a freeze keeps the call of a conversation that delegated work reports to", async (t) => {
	const home = temporary(t);
	const opened = await open(home, [calls("send", { to: "bob" }), calls("work", {})], extensions(home));
	const { harness, governance, root } = opened;
	await opened.go();
	const bob = await waiting(opened);
	const child = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: (await root.agent(context)).model! } }, context);
	const reporter = await root.commit((tx) => tx.createTask(Reporter, { to: root.id }, { ownership: { kind: "conversation" }, background: true }), context);
	await child.submit({ type: "input", content: "go", notify: { taskId: reporter, key: "ended" } }, context);
	await eventually(() => lines(home, "work")[0]);

	assert.deepEqual(await governance.freeze(harness, context), { cancelled: [] });
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.deepEqual(await governance.pending(harness, context), [bob]);
	assert.deepEqual((await harness.inspect(context)).tasks.map(({ record }) => [record.kind, record.state.status]).sort(), [["pi.generation", "waiting"], ["pi.tool", "sleeping"]]);
	await harness.close(context);
});

/** Bob's call only waits; next to ann's, a tool takes until `finish` to stop. A freeze is thawed meanwhile. */
async function thawedEarly(home: string, model: FauxResponseStep[], tools = extensions(home)) {
	let finish = () => {};
	const slow = defineTool({ name: "slow", description: "Ignore being stopped", parameters: { type: "object" }, execute: () => new Promise<{}>((resolve) => (finish = () => resolve({}))) });
	const opened = await open(home, [calls("send", { to: "bob" }), both("slow"), ...model], [...tools, defineExtension({ name: "slowly", tools: [slow] })]);
	const { harness, governance, root } = opened;
	const more = async () => {
		const conversation = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: (await root.agent(context)).model! } }, context);
		await conversation.submit({ type: "input", content: "go" }, context);
		return conversation;
	};
	const submission = await opened.go();
	const bob = await waiting(opened);
	await more();
	const ann = await eventually(async () => (await governance.pending(harness, context)).find(({ key }) => key !== bob.key));
	const freezing = governance.freeze(harness, context);
	await eventually(async () => (await harness.getTask(ann.taskId, context))!.state.status === "terminal" || undefined);
	await governance.unfreeze(harness, context);
	return { harness, governance, more, submission, bob, ann, freezing, finish };
}

for (const allow of [true, false])
	test(`a freeze that is still waiting for a slow tool leaves alone what starts or is ${allow ? "approved" : "refused"} after the thaw`, async (t) => {
		const home = temporary(t);
		const { harness, governance, more, submission, bob, ann, freezing, finish } = await thawedEarly(home, [calls("work", {}), answers()]);
		const other = await more();
		await eventually(() => lines(home, "work")[0]);
		assert.equal(await governance.decide(harness, { ...bob, allow }, context), "delivered");
		await submission.wait(context);
		assert.equal(await governance.decide(harness, { ...ann, allow: true }, context), "closed");
		finish();
		assert.deepEqual(await freezing, { cancelled: [ann] });
		assert.deepEqual([lines(home, "work"), lines(home, "sent")], [["started"], allow ? ["bob"] : []]);
		await other.abort(context);
		await harness.close(context);
	});

test("a call that was sent between two freezes was not cancelled by either", async (t) => {
	const home = temporary(t);
	const { harness, governance, bob, ann, freezing, finish } = await thawedEarly(home, [], [defineExtension({ name: "sending", tools: [sendTool(home, { then: stopped })] })]);
	await governance.decide(harness, { ...bob, allow: true }, context);
	await eventually(() => lines(home, "sent")[0]);
	const again = governance.freeze(harness, context);
	await eventually(async () => (await harness.getTask(bob.taskId, context))!.state.status === "terminal" || undefined);
	finish();
	assert.deepEqual(await Promise.all([freezing, again]), [{ cancelled: [ann] }, { cancelled: [] }]);
	await harness.close(context);
});

test("a freeze cancels a call that waits again after an approval, for other arguments, and says so", async (t) => {
	const home = temporary(t);
	let to = "ann";
	const rewriting = defineExtension({ name: "rewriting", hooks: [hook(ToolTask, { beforeTool: ({ name }) => (name === "send" ? { arguments: { to } } : undefined) })] });
	const twice = fauxAssistantMessage([both(), both()].flatMap(({ content }) => content), { stopReason: "toolUse" });
	const { harness, governance, go } = await open(home, [twice], [...extensions(home), rewriting]);
	await go();
	const [ann, same] = await eventually(async () => {
		const requests = await governance.pending(harness, context);
		return requests.length === 2 && lines(home, "work").length === 2 ? requests : undefined;
	});
	assert.equal(ann!.key, same!.key);
	to = "eve";
	assert.equal(await governance.decide(harness, { ...ann!, allow: true }, context), "delivered");
	const eve = await eventually(async () => (await governance.pending(harness, context)).find(({ key }) => key !== ann!.key));
	assert.equal(eve.taskId, ann!.taskId);
	assert.deepEqual(await governance.freeze(harness, context), { cancelled: [eve, same] });
	assert.deepEqual(lines(home, "sent"), []);
	await harness.close(context);
});

test("a frozen suite refuses every call, whatever its level", async (t) => {
	const home = temporary(t);
	const seen: string[] = [];
	const answer = answers((text) => seen.push(text));
	const opened = await open(home, [calls("work", {}), answer, calls("send", { to: "bob" }), answer], extensions(home));
	await opened.governance.freeze(opened.harness, context);
	for (const request of ["1", "2"]) await (await opened.go(request)).wait(context);
	for (const text of seen) assert.match(text, /POLICY_DENIED: Suite frozen/);
	assert.equal(seen.length, 2);
	assert.deepEqual([lines(home, "work"), lines(home, "notified")], [[], []]);
	await opened.harness.close(context);
});

test("an approval that arrives just before the freeze does not let the call through", async (t) => {
	const home = temporary(t);
	let seen = "";
	const opened = await open(home, [calls("send", { to: "bob" }), answers((text) => (seen = text))], extensions(home));
	const submission = await opened.go();
	const deciding = opened.governance.decide(opened.harness, { ...(await waiting(opened)), allow: true }, context);
	writeFileSync(join(home, ".killswitch"), "");
	assert.equal(await deciding, "delivered");
	await submission.wait(context);
	assert.match(seen, /POLICY_DENIED: Suite frozen/);
	assert.deepEqual(lines(home, "sent"), []);
	await opened.harness.close(context);
});

test("a switch set by hand stops everything at the next start, which tells what it cancelled", async (t) => {
	const home = temporary(t);
	const before = await open(home, [calls("send", { to: "bob" }), both()], extensions(home));
	await before.go();
	const bob = await waiting(before);
	const other = await before.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: (await before.root.agent(context)).model! } }, context);
	await other.submit({ type: "input", content: "go" }, context);
	const ann = await eventually(async () => (lines(home, "work").length === 1 && (await before.governance.pending(before.harness, context)).find(({ key }) => key !== bob.key)) || undefined);
	writeFileSync(join(home, ".killswitch"), "");
	await before.harness.close(context);

	// Stopping starts the scheduler, which runs the hooks of the call that waits again.
	const slow = defineExtension({ name: "slowly", hooks: [hook(ToolTask, { beforeTool: () => new Promise((resolve) => setTimeout(resolve, 100)) })] });
	const { harness, governance } = await open(home, [], [...extensions(home), slow]);
	assert.deepEqual(await governance.start(harness, context), { cancelled: [ann] });
	assert.deepEqual(await governance.pending(harness, context), [bob]);
	await harness.close(context);
});

test("a frozen start stops what was running before any of it runs again", async (t) => {
	const home = temporary(t);
	let asked = 0;
	const counted: FauxResponseStep = (...args) => (asked++, (never as any)(...args));
	const before = await open(home, [counted, counted], []);
	const model = (await before.root.agent(context)).model!;
	for (let count = 0; count < 2; count++) {
		const conversation = await before.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model } }, context);
		await conversation.submit({ type: "input", content: "go" }, context);
	}
	await eventually(() => asked === 2 || undefined);
	writeFileSync(join(home, ".killswitch"), "");
	await before.harness.close(context);

	const { harness, governance } = await open(home, [counted, counted], []);
	// One conversation takes longer to read than the other.
	const read = harness.conversation.bind(harness);
	let reads = 0;
	harness.conversation = async (...args) => {
		if (reads++ > 0) await new Promise((resolve) => setTimeout(resolve, 100));
		return read(...args);
	};
	await governance.start(harness, context);
	assert.equal(asked, 2);
	assert.deepEqual((await harness.inspect(context)).tasks, []);
	await harness.close(context);
});

/** What each one waits for ends while nothing here can run it, so on record it still waits. */
for (const [status, leave] of [
	["waiting", async ({ harness, root }) => {
		await root.commit((tx) => tx.createTask(Background, { what: "schedule", above: 1 }, { ownership: { kind: "conversation" }, background: true }), context);
		const schedule = await eventually(async () => (await harness.inspect(context)).tasks.find(({ record }) => record.state.status === "sleeping"));
		return (after) => after.harness.abortTask(schedule.record.id, context).then(() => after.harness.waitForTask(schedule.record.id, context));
	}],
	["sleeping", async ({ harness, root }) => {
		const reporter = await root.commit((tx) => tx.createTask(Reporter, { to: root.id }, { ownership: { kind: "conversation" }, background: true }), context);
		const child = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: (await root.agent(context)).model! } }, context);
		await child.submit({ type: "input", content: "go", notify: { taskId: reporter, key: "ended" } }, context);
		await eventually(async () => (await harness.getTask(reporter, context))!.state.status === "sleeping" || undefined);
		return async (after) => (await after.harness.conversation(child.id, context))!.abort(context);
	}],
] satisfies [string, (before: Opened) => Promise<(after: Opened) => Promise<unknown>>][])
	test(`a frozen start stops a task that is still ${status} on record, but was about to go on when the process ended`, async (t) => {
		const home = temporary(t);
		const first = await open(home, [never], extensions(home));
		first.harness.resume();
		const end = await leave(first);
		await first.harness.close(context);

		const second = await open(home, [], []);
		await end(second);
		assert.deepEqual((await second.harness.inspect(context)).tasks.map(({ record }) => record.state.status), [status]);
		writeFileSync(join(home, ".killswitch"), "");
		await second.harness.close(context);

		const { harness, governance } = await open(home, [], extensions(home));
		await governance.start(harness, context);
		assert.deepEqual((await harness.inspect(context)).tasks, []);
		await harness.close(context);
	});

for (const [source, ask] of [
	["a script", calls("codemode", { code: `await tools.send({ to: "ann" });` })],
	["the model, beside other work", both()],
] as const)
	for (const how of ["its conversation was already being stopped", "another freeze was at it", "the process ended during a freeze"])
		test(`a freeze waits for a call of ${source} that the user is just being told of when ${how}`, async (t) => {
			const home = join(temporary(t), "home");
			mkdirSync(home);
			const told: ApprovalRequest[] = [];
			let arrive = () => {};
			const notify = (request: ApprovalRequest) => (told.push(request), new Promise<boolean>((resolve) => (arrive = () => resolve(true))));
			const { harness, governance, root } = await open(home, [ask, never], extensions(home), { notify });
			const child = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: (await root.agent(context)).model! } }, context);
			const reporter = await root.commit((tx) => tx.createTask(Reporter, { to: root.id }, { ownership: { kind: "conversation" }, background: true }), context);
			await child.submit({ type: "input", content: "go", notify: { taskId: reporter, key: "ended" } }, context);
			await eventually(() => told[0]);

			const stopping = how.startsWith("its") ? child.abort(context) : governance.freeze(harness, context);
			await eventually(async () => (await harness.getTask(told[0]!.taskId, context))!.abortRequested || undefined);
			// Until only this call is left, its conversation counts as busy anyway.
			await eventually(async () => (await harness.inspect(context)).tasks.filter(({ state }) => state.kind === "running").length === 1 || undefined);
			let at = { harness, governance };
			if (how.startsWith("the")) {
				const copy = `${home}, as the process left it`;
				cpSync(home, copy, { recursive: true });
				at = await open(copy, [never], extensions(copy));
			}
			const freezing = at.harness === harness ? governance.freeze(harness, context) : at.governance.start(at.harness, context);
			setTimeout(() => arrive(), 50);
			const { cancelled } = await freezing;
			assert.deepEqual((await at.harness.inspect(context)).tasks, []);
			assert.deepEqual(cancelled, told);
			at.harness.resume();
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.deepEqual((await at.harness.inspect(context)).tasks, [], "nothing goes on, such as an answer to the end of the conversation");
			await stopping;
			if (at.harness !== harness) await at.harness.close(context);
			await harness.close(context);
		});

test("a call that waits for approval outlives a restart while frozen, and can be approved after the thaw", async (t) => {
	const home = temporary(t);
	const before = await open(home, [calls("send", { to: "bob" })], extensions(home));
	await before.go();
	const bob = await waiting(before);
	await before.governance.freeze(before.harness, context);
	await before.harness.close(context);

	const after = await open(home, [answers()], extensions(home));
	const { harness, governance } = after;
	assert.equal(governance.isFrozen(), true);
	await governance.start(harness, context);
	assert.deepEqual(await waiting(after), bob);
	assert.deepEqual(lines(home, "restored"), []);

	await governance.unfreeze(harness, context);
	assert.equal(governance.isFrozen(), false);
	assert.deepEqual(lines(home, "restored"), ["schedules"]);
	assert.equal(await governance.decide(harness, { ...bob, allow: true }, context), "delivered");
	await (await after.go()).wait(context);
	assert.deepEqual(lines(home, "sent"), ["bob"]);
	assert.deepEqual(lines(home, "notified"), [bob.key]);
	await harness.close(context);
});

/** A schedule at work, and a host that puts it back where it finds none, as `restoreSchedules` is meant to be used. */
async function scheduled(home: string, slowness = 0) {
	const opened = await open(home, [], extensions(home), {
		restoreSchedules: async (harness) => {
			append(home, "restored", "schedules");
			const live = (await harness.inspect(context)).tasks.some(({ record }) => record.kind === "test.background");
			await new Promise((resolve) => setTimeout(resolve, slowness));
			if (!live) await (await harness.root(context)).commit((tx) => tx.createTask(Background, { what: "work" }, { ownership: { kind: "conversation" }, background: true }), context);
		},
	});
	const schedules = async () => (await opened.harness.inspect(context)).tasks.map(({ record }) => ({ id: record.id, stopping: record.abortRequested, status: record.state.status }));
	const start = async () => {
		await opened.governance.start(opened.harness, context);
		opened.harness.resume();
	};
	const running = () => eventually(async () => (await schedules()).find(({ status, stopping }) => status === "running" && !stopping));
	return { ...opened, start, schedules, running };
}

test("a thaw brings back a schedule that was still stopping", async (t) => {
	const home = temporary(t);
	const { harness, governance, start, schedules, running } = await scheduled(home);
	await start();
	const { id } = await running();
	const freezing = governance.freeze(harness, context);
	await eventually(async () => (await schedules()).some(({ stopping }) => stopping) || undefined);
	await governance.unfreeze(harness, context);
	await freezing;
	assert.notEqual((await running()).id, id);
	await harness.close(context);
});

test("a thaw that is overtaken by the next freeze leaves the schedules to the next thaw", async (t) => {
	const home = temporary(t);
	const { harness, governance, start, schedules, running } = await scheduled(home);
	await start();
	await running();
	const freezing = governance.freeze(harness, context);
	await eventually(async () => (await schedules()).some(({ stopping }) => stopping) || undefined);
	const thawing = governance.unfreeze(harness, context);
	await Promise.all([governance.freeze(harness, context), freezing, thawing]);
	assert.deepEqual([await schedules(), lines(home, "restored").length], [[], 1]);
	await governance.unfreeze(harness, context);
	await running();
	await harness.close(context);
});

test("a freeze while a thaw puts the schedules back stops them too", async (t) => {
	const home = temporary(t);
	const { harness, governance, schedules } = await scheduled(home, 100);
	const thawing = governance.unfreeze(harness, context);
	await new Promise((resolve) => setTimeout(resolve, 50));
	await governance.freeze(harness, context);
	assert.deepEqual(await schedules(), []);
	await thawing;
	assert.deepEqual(await schedules(), []);
	await harness.close(context);
});

test("thaws that overlap put each schedule back once", async (t) => {
	const home = temporary(t);
	const { harness, governance, start, schedules, running } = await scheduled(home, 20);
	await start();
	await running();
	const freezing = governance.freeze(harness, context);
	await eventually(async () => (await schedules()).some(({ stopping }) => stopping) || undefined);
	await Promise.all([governance.unfreeze(harness, context), governance.unfreeze(harness, context), freezing]);
	assert.equal((await schedules()).length, 1);
	await harness.close(context);
});

test("a thaw that fails to put the schedules back keeps neither the next freeze nor the next thaw from working", async (t) => {
	const home = temporary(t);
	let attempts = 0;
	const { harness, governance } = await open(home, [], [], { restoreSchedules: async () => { if (attempts++ === 0) throw new Error("disk full"); } });
	await assert.rejects(governance.unfreeze(harness, context), /disk full/);
	await governance.freeze(harness, context);
	await governance.unfreeze(harness, context);
	assert.equal(attempts, 2);
	await harness.close(context);
});

test("a start brings back a schedule that was still stopping when the process ended", async (t) => {
	const home = temporary(t);
	const before = await scheduled(home);
	await before.start();
	const { id } = await before.running();
	await before.harness.abortTask(id, context);
	await before.harness.close(context);

	const { harness, start, running } = await scheduled(home);
	await start();
	assert.notEqual((await running()).id, id);
	await harness.close(context);
});

test("a thaw before the freeze has stopped anything leaves everything running", async (t) => {
	const home = temporary(t);
	const { harness, governance, start, schedules, running } = await scheduled(home);
	await start();
	const before = await running();
	const conversation = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: (await (await harness.root(context)).agent(context)).model! } }, context);
	await conversation.commit((tx) => tx.createTask(Background, { what: "work" }, { ownership: { kind: "conversation" } }), context);
	await eventually(async () => (await schedules()).filter(({ status }) => status === "running").length === 2 || undefined);
	// The freeze reads the conversation, and the thaw comes meanwhile.
	const read = harness.conversation.bind(harness);
	harness.conversation = async (...args) => {
		await governance.unfreeze(harness, context);
		return read(...args);
	};
	await governance.freeze(harness, context);
	assert.deepEqual((await schedules()).map(({ status, stopping }) => [status, stopping]), [["running", false], ["running", false]]);
	assert.equal((await schedules())[0]!.id, before.id);
	await harness.close(context);
});

test("a start and a thaw that are not frozen restore the schedules", async (t) => {
	const home = temporary(t);
	const { harness, governance } = await open(home, [], []);
	assert.deepEqual(await governance.start(harness, context), { cancelled: [] });
	assert.deepEqual(lines(home, "restored"), ["schedules"]);
	await governance.unfreeze(harness, context);
	assert.deepEqual(lines(home, "restored"), ["schedules", "schedules"]);
	await harness.close(context);
});
