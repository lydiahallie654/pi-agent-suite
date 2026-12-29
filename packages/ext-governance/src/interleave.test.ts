// Freezes, thaws, approvals, aborts and restarts in random order. They overlap in more ways than anyone can list, and what a
// listed test misses here is a message sent twice or work that runs on while frozen.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTask, defineTool } from "@earendil-works/pi-durable";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import type { ApprovalRequest } from "./index.ts";
import { temporary, test } from "./test-case.ts";
import { context, lines, open, Reporter, sendTool } from "./test-harness.ts";

/** Chosen so that several of them go wrong when a guard is taken out of a freeze or a thaw: few seeds meet the rare overlaps. */
const SEEDS = [7, 8, 27, 33, 50, 73, 100, 199, 228, 328, 336, 443, 1203, 1318, 2223, 2424, 3493, 3533, 5226, 7794, 11495];
const STEPS = 12;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const aborted = (signal: AbortSignal) => new Promise<unknown>((resolve) => (signal.aborted ? resolve(null) : signal.addEventListener("abort", resolve)));

/** The same numbers from 0 to 1 for the same seed. */
function random(seed: number): () => number {
	let state = seed * 7919;
	return () => (state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff;
}

/** Runs until it is stopped, which takes `slow` milliseconds. */
const Schedule = defineTask<{ slow: number }, { phase: "run" }, null>({
	name: "test.schedule",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: { run: async (_task, runtime) => void (await aborted(runtime.signal)) },
	abort: async (task, runtime, ctx) => {
		await sleep(task.input.slow);
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
	},
});

const schedules = async (harness: Harness) => (await harness.inspect(context)).tasks.filter(({ record }) => record.kind === "test.schedule");

/** Takes the steps of `seed`, and returns what is wrong after them. */
async function run(home: string, seed: number): Promise<string[]> {
	const chance = random(seed);
	// Apart from the steps, as who asks for the next one of these depends on the machine.
	const next = random(seed + 1000);
	const upTo = (ms: number) => Math.round(next() * ms);
	const wrong: string[] = [];
	const steps: string[] = [];
	const check = (holds: boolean, what: string) => void (holds || wrong.push(`${what} with seed ${seed}, after ${steps.join(", ")}`));

	/** What the user was shown, and what became of it. */
	const shown: ApprovalRequest[] = [];
	const answered: string[] = [];
	const approved: string[] = [];
	const cancelled: string[] = [];
	const excused: string[] = [];

	/** From the end of a freeze to the next thaw or restart. */
	let still = false;
	let freezing = 0;
	let thaws = 0;
	const stir = () => {
		still = false;
		thaws++;
	};
	let count = 0;
	const model: FauxResponseStep = (request) => {
		check(!still, "the model asked while frozen");
		if (request.messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("done");
		const to = `${count++}`;
		const work = fauxToolCall("work", {});
		const send = fauxToolCall("send", { to });
		const script = fauxToolCall("codemode", { code: `await tools.send({ to: "${to}" });` });
		return fauxAssistantMessage([[send, work], [send], [work], [script], [script, work]][Math.floor(next() * 5)]!, { stopReason: "toolUse" });
	};
	const work = defineTool({
		name: "work",
		description: "Work until stopped",
		parameters: { type: "object" },
		execute: async (_args, _api, { abortSignal }) => {
			check(!still, "a tool started while frozen");
			await aborted(abortSignal!);
			await sleep(upTo(80));
			return {};
		},
	});
	const send = sendTool(home, { then: async (signal) => void (await Promise.race([sleep(upTo(60)), aborted(signal)])) });
	const reopen = () =>
		open(home, Array(STEPS * 2).fill(model), [defineExtension({ name: "working", tasks: [Schedule, Reporter], tools: [work, send] })], {
			notify: async (request) => {
				shown.push(request);
				await sleep(next() < 0.5 ? 0 : upTo(200));
				return next() < 0.8;
			},
			restoreSchedules: async (harness) => {
				const missing = (await schedules(harness)).length === 0;
				await sleep(upTo(30));
				if (missing) await (await harness.root(context)).commit((tx) => tx.createTask(Schedule, { slow: upTo(60) }, { ownership: { kind: "conversation" }, background: true }), context);
			},
		});

	let going: Promise<unknown>[] = [];
	const start = async () => {
		const opened = await reopen();
		const starting = opened.governance.start(opened.harness, context);
		if (opened.governance.isFrozen()) stopped(starting);
		else settle(starting);
		settle(starting.then(() => opened.harness.resume()));
		return opened;
	};
	// A restart cuts off what has not settled.
	const settle = (step: Promise<unknown>) => going.push(step.catch((error) => check(/closed/.test(String(error)), String(error))));
	const checkStill = async () => {
		const before = thaws;
		// After a restart, a call that waits for approval runs its hooks once more.
		const asking = (await governance.pending(harness, context)).map(({ taskId }) => taskId);
		const live = (await harness.inspect(context)).tasks.filter(({ record, state }) => record.abortRequested || !(["sleeping", "waiting"].includes(state.kind) || asking.includes(record.id)));
		check(thaws !== before || live.length === 0, `${live.map(({ record, state }) => `${record.kind} ${state.kind}`)} while frozen`);
	};
	const stopped = (step: ReturnType<typeof governance.freeze>) => {
		const before = thaws;
		freezing++;
		settle(
			step.then(async (result) => {
				freezing--;
				cancelled.push(...result.cancelled.map(({ preview }) => preview));
				if (thaws !== before) return;
				still = true;
				await checkStill();
			}),
		);
	};
	let { harness, governance, root } = await start();

	const conversations: ConversationId[] = [];
	const create = async () => {
		const conversation = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: (await root.agent(context)).model! } }, context);
		conversations.push(conversation.id);
		return conversation;
	};
	const onePending = async () => {
		const calls = await governance.pending(harness, context);
		return calls[Math.floor(chance() * calls.length)];
	};
	const take: Record<string, () => Promise<unknown>> = {
		submit: async () => {
			if (!governance.isFrozen()) await (await create()).submit({ type: "input", content: "go" }, context);
		},
		delegate: async () => {
			if (governance.isFrozen()) return;
			const [child, to] = [await create(), await create()];
			const reporter = await root.commit((tx) => tx.createTask(Reporter, { to: to.id }, { ownership: { kind: "conversation" }, background: true }), context);
			await child.submit({ type: "input", content: "go", notify: { taskId: reporter, key: "ended" } }, context);
		},
		abort: async () => {
			const call = await onePending();
			if (governance.isFrozen() || !call) return;
			for (const { preview, conversationId } of shown) if (conversationId === call.conversationId) excused.push(preview);
			settle((await harness.conversation(call.conversationId, context))!.abort(context));
		},
		freeze: async () => stopped(governance.freeze(harness, context)),
		thaw: async () => {
			stir();
			settle(governance.unfreeze(harness, context));
		},
		decide: async () => {
			const call = await onePending();
			const allow = chance() < 0.7;
			if (!call || (await governance.decide(harness, { ...call, allow }, context)) !== "delivered") return;
			answered.push(call.preview);
			if (allow) approved.push(call.preview);
		},
		restart: async () => {
			const luck = chance();
			// A person can also set the switch by hand.
			if (luck < 0.3) writeFileSync(join(home, ".killswitch"), "");
			// Closing writes what a process that is killed never gets to write: that one leaves its files as they are now.
			if (luck < 0.15 || luck > 0.65) {
				const left = home;
				home += "'";
				cpSync(left, home, { recursive: true });
			}
			stir();
			// The process ends before a freeze could say what it cancelled.
			if (freezing > 0) excused.push(...shown.map(({ preview }) => preview));
			await harness.close(context);
			freezing = 0;
			({ harness, governance, root } = await start());
		},
	};
	const often = ["submit", "submit", "delegate", "delegate", "abort", "abort", "freeze", "freeze", "freeze", "thaw", "thaw", "thaw", "decide", "decide", "decide", "restart"];
	for (let step = 0; step < STEPS; step++) {
		const name = often[Math.floor(chance() * often.length)]!;
		const pause = chance() < 0.3 ? 0 : Math.round(chance() * 40);
		steps.push(`${name} ${pause}`);
		await take[name]!();
		if (pause > 0) await sleep(pause);
	}
	await Promise.all(going);

	if (governance.isFrozen()) {
		await checkStill();
		await sleep(50);
	} else check((await schedules(harness)).filter(({ record }) => !record.abortRequested).length === 1, `${(await schedules(harness)).length} schedules`);
	const left = (await governance.pending(harness, context)).map(({ preview }) => preview);
	const lost = shown.filter(({ preview }) => ![...answered, ...cancelled, ...excused, ...left].includes(preview));
	check(lost.length === 0, `${lost.length} calls gone without a word`);
	await governance.freeze(harness, context);
	const sent = lines(home, "sent").map((to) => `Send a message to ${to}`);
	check(new Set(sent).size === sent.length, "sent twice");
	check(sent.every((message) => approved.includes(message)), "sent without approval");
	check(!answered.some((message) => cancelled.includes(message)), "answered, and told as cancelled");
	for (const id of conversations) {
		const { messages } = await (await harness.conversation(id, context))!.context(context);
		const asked = messages.flatMap((message) => (message.role === "assistant" ? message.content.filter((item) => item.type === "toolCall") : []));
		for (const result of messages.filter((message) => message.role === "toolResult")) {
			const { name, arguments: args } = asked.find(({ id }) => id === result.toolCallId)!;
			const message = `Send a message to ${args.to ?? /to: "(\d+)"/.exec(String(args.code))?.[1]}`;
			const unsure = JSON.stringify(result.content).includes("may have partially run");
			check(!(result.isError && !unsure && sent.includes(message)), "the model was not told that a message may have been sent");
			check(!(name === "send" && unsure && !approved.includes(message)), "the model was told that a message may have been sent, before it was approved");
		}
	}
	await harness.close(context);
	return wrong;
}

// It takes a second or two, but longer than the 10 seconds of the other tests when the machine is busy.
test("in any order, a freeze stops everything, a thaw restores each schedule once, and an approved message is sent at most once", async (t) => {
	const home = temporary(t);
	const wrong = await Promise.all(
		SEEDS.map((seed) => {
			const own = join(home, `${seed}`);
			mkdirSync(own);
			return run(own, seed);
		}),
	);
	assert.deepEqual(wrong.flat(), []);
}, 60_000);
