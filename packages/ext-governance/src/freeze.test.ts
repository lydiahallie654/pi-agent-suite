import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTask, defineTool, hook, SubmissionSettled, ToolTask } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ApprovalRequest } from "./index.ts";
import { temporary, test } from "./test-case.ts";
import { answers, append, calls, context, eventually, lines, open, sendTool, waiting } from "./test-harness.ts";

const stopped = (signal: AbortSignal) => new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
const failure = fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded" });

/** A model that never answers. */
const never: FauxResponseStep = (_request, options) => new Promise((_resolve, reject) => options!.signal!.addEventListener("abort", () => reject(new Error("stopped"))));

const HOUR = 60 * 60 * 1000;

/** A background task: `work` runs until it is stopped, `schedule` sleeps until tomorrow, `delegate` waits for a `work` of its own. */
const Background = defineTask<{ what: "work" | "schedule" | "delegate" }, { phase: "run" }, null>({
	name: "test.background",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: {
		run: async (task, runtime, ctx) => {
			if (task.input.what === "schedule") return runtime.sleepUntil(runtime.now() + 24 * HOUR, { phase: "run" }, ctx);
			if (task.input.what === "work") return stopped(runtime.signal);
			await runtime.commit(async (tx) => {
				const on = await tx.createTask(Background, { what: "work" as const }, { ownership: { kind: "task", taskId: task.id } });
				return { status: "waiting", on: [on], policy: "allSettled", checkpoint: { phase: "run" } };
			}, ctx);
		},
	},
	abort: async (_task, runtime, ctx) => {
		await new Promise((resolve) => setTimeout(resolve, 50));
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
	},
});

/** Delegated work: tells `to` when the conversation that it waits for has ended. */
const Reporter = defineTask<{ to: ConversationId }, { phase: "wait" } | { phase: "report" }, null>({
	name: "test.reporter",
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: {
		wait: (_task, runtime, ctx) => runtime.commit(() => ({ status: "sleeping", signals: [SubmissionSettled.key("ended")], checkpoint: { phase: "report" } }), ctx),
		report: async (task, runtime, ctx) => {
			await (await runtime.conversation(task.input.to, ctx))!.submit({ type: "input", content: "it ended", requestId: `report:${task.id}` }, ctx);
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
		},
	},
	abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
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
				execute: async (_args, _api, ctx) => {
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
const both = fauxAssistantMessage([...(calls("work", {}) as any).content, ...(calls("send", { to: "ann" }) as any).content], { stopReason: "toolUse" });

test("a freeze stops what runs, and keeps the calls that only wait for approval", async (t) => {
	const home = temporary(t);
	// One conversation at a time takes its answers from this list.
	const script = calls("codemode", { code: `// @options: {"timeout_ms": 3600000}\nawait tools.send({ to: "bob" });` });
	const opened = await open(home, [script, both, never, failure], extensions(home));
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
	const retrying = await more();
	await inState(retrying.id, "pi.generation", "sleeping");
	const [work, schedule, delegate] = await root.commit(async (tx) => Promise.all((["work", "schedule", "delegate"] as const).map((what) => tx.createTask(Background, { what }, { ownership: { kind: "conversation" }, background: true }))), context);
	const now = async () => (await states()).filter(({ kind }) => kind === "test.background").map(({ id, owner, status }) => [owner ?? id, status]);
	await eventually(async () => (await now()).filter(([, status]) => status !== "pending").length === 4 || undefined);
	assert.deepEqual(await now(), [[work, "running"], [schedule, "sleeping"], [delegate, "waiting"], [delegate, "running"]]);

	const { cancelled } = await governance.freeze(harness, context);
	assert.deepEqual(cancelled.map(({ preview }) => preview), ["Send a message to ann"]);
	assert.equal(governance.isFrozen(), true);
	assert.deepEqual(lines(home, "work"), ["started", "stopped"]);
	const left = await states();
	for (const { id } of [working, generating, retrying]) assert.equal(left.some(({ conversationId }) => conversationId === id), false);
	assert.deepEqual(await now(), [[schedule, "sleeping"]]);
	assert.deepEqual(await governance.pending(harness, context), [bob]);

	// Nothing new runs, whatever its level, and an approval has to wait for the thaw.
	assert.equal(await governance.decide(harness, { ...bob, allow: true }, context), "frozen");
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

test("a freeze also stops what the stopping itself starts", async (t) => {
	const home = temporary(t);
	const { harness, governance, root } = await open(home, [calls("work", {}), never], extensions(home));
	const child = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: (await root.agent(context)).model! } }, context);
	const reporter = await root.commit((tx) => tx.createTask(Reporter, { to: root.id }, { ownership: { kind: "conversation" }, background: true }), context);
	await child.submit({ type: "input", content: "go", notify: { taskId: reporter, key: "ended" } }, context);
	await eventually(() => lines(home, "work")[0]);

	await governance.freeze(harness, context);
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.deepEqual((await harness.inspect(context)).tasks.map(({ record }) => record.kind), []);
	await harness.close(context);
});

test("a freeze that is still waiting for a slow tool leaves alone what starts after the thaw", async (t) => {
	const home = temporary(t);
	let finish = () => {};
	const slow = defineTool({ name: "slow", description: "Ignore being stopped", parameters: { type: "object" }, execute: () => new Promise<{}>((resolve) => (finish = () => resolve({}))) });
	const { harness, governance, root } = await open(home, [calls("slow", {}), calls("work", {})], [...extensions(home), defineExtension({ name: "slowly", tools: [slow] })]);
	await root.submit({ type: "input", content: "go" }, context);
	const running = async (count: number) => eventually(async () => (await harness.inspect(context)).tasks.filter(({ record }) => record.kind === "pi.tool" && record.state.status === "running").length === count || undefined);
	await running(1);
	const freezing = governance.freeze(harness, context);
	await eventually(async () => (await harness.inspect(context)).tasks.some(({ record }) => record.abortRequested) || undefined);
	await governance.unfreeze(harness, context);
	const other = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: (await root.agent(context)).model! } }, context);
	await other.submit({ type: "input", content: "go" }, context);
	await eventually(() => lines(home, "work")[0]);
	finish();
	await freezing;
	assert.deepEqual(lines(home, "work"), ["started"]);
	await other.abort(context);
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
	const before = await open(home, [calls("send", { to: "bob" }), both], extensions(home));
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

test("a start that is not frozen restores the schedules", async (t) => {
	const home = temporary(t);
	const { harness, governance } = await open(home, [], []);
	await governance.start(harness, context);
	assert.deepEqual(lines(home, "restored"), ["schedules"]);
	await harness.close(context);
});
