// Freezes, thaws, approvals and restarts in random order. They overlap in more ways than anyone can list, and what a
// listed test misses here is a message sent twice or work that runs on while frozen.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTask, defineTool } from "@earendil-works/pi-durable";
import type { Harness } from "@earendil-works/pi-durable";
import { temporary, test } from "./test-case.ts";
import { append, context, lines, open, sendTool } from "./test-harness.ts";

/** Chosen so that several of them go wrong when a guard is taken out of a freeze or a thaw: few seeds meet the rare overlaps. */
const SEEDS = [3, 11, 12, 29, 38, 43, 59, 63, 78, 102, 117, 131, 148, 156, 166, 174];
const STEPS = 12;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const aborted = (signal: AbortSignal) => new Promise<unknown>((resolve) => (signal.aborted ? resolve(null) : signal.addEventListener("abort", resolve)));

/** The same numbers from 0 to 1 for the same seed. */
function random(seed: number): () => number {
	let state = seed * 7919;
	return () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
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
	const upTo = ((next) => (ms: number) => Math.round(next() * ms))(random(seed + 1000));
	const wrong: string[] = [];
	const steps: string[] = [];
	const check = (holds: boolean, what: string) => void (holds || wrong.push(`${what} with seed ${seed}, after ${steps.join(", ")}`));

	let count = 0;
	const model: FauxResponseStep = (request) => {
		if (request.messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("done");
		const tools = [fauxToolCall("send", { to: `${count++}` }), fauxToolCall("work", {})];
		return fauxAssistantMessage([tools, tools.slice(0, 1), tools.slice(1)][upTo(2)]!, { stopReason: "toolUse" });
	};
	const work = defineTool({
		name: "work",
		description: "Work until stopped",
		parameters: { type: "object" },
		execute: async (_args, _api, { abortSignal }) => {
			append(home, "work", "started");
			await aborted(abortSignal!);
			await sleep(upTo(80));
			return {};
		},
	});
	const send = sendTool(home, { then: async (signal) => void (await Promise.race([sleep(upTo(60)), aborted(signal)])) });
	const reopen = () =>
		open(home, Array(STEPS * 2).fill(model), [defineExtension({ name: "working", tasks: [Schedule], tools: [work, send] })], {
			restoreSchedules: async (harness) => {
				const missing = (await schedules(harness)).length === 0;
				await sleep(upTo(30));
				if (missing) await (await harness.root(context)).commit((tx) => tx.createTask(Schedule, { slow: upTo(60) }, { ownership: { kind: "conversation" }, background: true }), context);
			},
		});

	const cancelled: string[] = [];
	const approved: string[] = [];
	let going: Promise<unknown>[] = [];
	const start = async () => {
		const opened = await reopen();
		stopped(opened.governance.start(opened.harness, context));
		opened.harness.resume();
		return opened;
	};
	// A restart cuts off what has not settled.
	const settle = (step: Promise<unknown>) => going.push(step.catch((error) => check(/closed/.test(String(error)), String(error))));
	const stopped = (step: ReturnType<typeof governance.freeze>) => settle(step.then((result) => cancelled.push(...result.cancelled.map(({ preview }) => preview))));
	let { harness, governance, root } = await start();

	const take: Record<string, () => Promise<unknown>> = {
		submit: async () => {
			if (governance.isFrozen()) return;
			const conversation = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: (await root.agent(context)).model! } }, context);
			await conversation.submit({ type: "input", content: "go" }, context);
		},
		freeze: async () => stopped(governance.freeze(harness, context)),
		thaw: async () => settle(governance.unfreeze(harness, context)),
		approve: async () => {
			const [call] = await governance.pending(harness, context);
			if (call && (await governance.decide(harness, { ...call, allow: true }, context)) === "delivered") approved.push(call.preview);
		},
		restart: async () => {
			await harness.close(context);
			({ harness, governance, root } = await start());
		},
	};
	const often = ["submit", "submit", "submit", "submit", "freeze", "freeze", "freeze", "thaw", "thaw", "thaw", "approve", "approve", "approve", "restart"];
	for (let step = 0; step < STEPS; step++) {
		const name = often[Math.floor(chance() * often.length)]!;
		const pause = chance() < 0.3 ? 0 : Math.round(chance() * 40);
		steps.push(`${name} ${pause}`);
		await take[name]!();
		if (pause > 0) await sleep(pause);
	}
	await Promise.all(going);

	if (governance.isFrozen()) {
		const started = lines(home, "work").length;
		// After a restart, a call that waits for approval runs its hooks once more.
		const asking = (await governance.pending(harness, context)).map(({ taskId }) => taskId);
		const running = (await harness.inspect(context)).tasks.filter(({ record }) => !["sleeping", "waiting"].includes(record.state.status) && !asking.includes(record.id));
		check(running.length === 0, `${running.map(({ record }) => `${record.kind} ${record.state.status}`)} while frozen`);
		await sleep(50);
		check(lines(home, "work").length === started, "something started while frozen");
	} else check((await schedules(harness)).filter(({ record }) => !record.abortRequested).length === 1, `${(await schedules(harness)).length} schedules`);
	await governance.freeze(harness, context);
	const sent = lines(home, "sent").map((to) => `Send a message to ${to}`);
	check(new Set(sent).size === sent.length, "sent twice");
	check(sent.every((message) => approved.includes(message)), "sent without approval");
	check(!sent.some((message) => cancelled.includes(message)), "sent, and told as cancelled");
	await harness.close(context);
	return wrong;
}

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
});
