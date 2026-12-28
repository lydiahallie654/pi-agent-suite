// Run by acceptance.test.ts. `flow`: exit A1, everything memory-core does, one after the other. `dream <file>`: exit A2,
// a process that dreams as soon as it is up; with `stop` it halts in the middle of merging its second batch, to be killed.
import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { dream, explain, learn, MemoryStore, recall, type MemoryHost } from "./index.ts";

const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 11, 1);
const never = new AbortController().signal;
const usage: Usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/** A model that answers with what `reply` makes of the input. */
const scripted = (reply: (input: any) => object, asked = { times: 0 }): MemoryHost => ({
	models: [{ id: "scripted" } as Model<Api>],
	allow: () => true,
	complete: async (_model, _prompt, input) => {
		assert.ok(++asked.times < 20, "asks without end");
		return { text: JSON.stringify(reply(JSON.parse(input))), usage };
	},
});

async function flow(): Promise<void> {
	const store = new MemoryStore(":memory:");
	const commit = ["提交信息", "commit message"];
	const lessons: Record<string, object> = {
		"帮我提交一下，提交信息以后都写英文": { kind: "preference", content: "提交信息写英文", terms: commit },
		"commit message in English, one sentence": { kind: "preference", content: "提交信息用英文，一句话", terms: commit },
		"数据库端口是 5432": { kind: "fact", content: "数据库端口是 5432", terms: ["数据库", "database", "端口", "port"] },
		"说错了，是 5433": { kind: "fact", content: "数据库端口是 5433", terms: ["数据库", "database", "端口", "port"], replaces: "5432" },
		"今天天气不错": {},
	};
	const teacher = scripted(({ messages, records }) => ({
		memories: messages.flatMap(({ id, text }: any) => {
			const { replaces, ...memory } = lessons[text] as any;
			return memory.content ? [{ message: id, quote: text, ...memory, replaces: records.filter((record: any) => replaces && record.content.includes(replaces)).map((record: any) => record.id) }] : [];
		}),
	}));

	// Capture and learn, a session a day.
	const sessions = [["帮我提交一下，提交信息以后都写英文", "数据库端口是 5432"], ["今天天气不错", "说错了，是 5433"], ["commit message in English, one sentence"]];
	for (const [day, texts] of sessions.entries()) {
		for (const [i, text] of texts.entries()) store.addMessage({ session: day === 1 ? "s0" : `s${day}`, entry: `${day}.${i}`, at: START + day * 5 * DAY, text });
		await learn(store, teacher, never);
	}

	// Recall what bears on the question, and where it comes from.
	const [port, ...others] = recall(store, "数据库连不上，端口是多少？");
	assert.equal(port?.content, "数据库端口是 5433");
	assert.deepEqual(others, []);
	assert.deepEqual(explain(store, port.id)!.replaced.map(({ content, evidence }) => [content, evidence[0]!.text]), [["数据库端口是 5432", "数据库端口是 5432"]]);
	assert.deepEqual(recall(store, "写一首关于秋天的诗"), []);

	// Dream, then a habit, then back to what there was.
	const before = store.export();
	const run = await dream(store, scripted(({ records }) => ({
		operations: [{ merge: records.map((record: any) => record.id), kind: "preference", content: "提交信息写英文，一句话" }],
	})), never);
	assert.deepEqual(recall(store, "提交信息怎么写").map(({ content }) => content), ["提交信息写英文，一句话"]);
	const again = store.addMessage({ session: "s3", entry: "3.0", at: START + 20 * DAY, text: "提交信息老规矩" });
	await learn(store, scripted(({ messages, records }) => ({ memories: [{ message: messages[0].id, quote: "提交信息老规矩", same: records[0].id }] })), never);
	assert.deepEqual(store.habits().map(({ content, sessions }) => [content, sessions]), [["提交信息写英文，一句话", 3]]);

	store.undoDream(run!.id);
	const { memories, messages } = store.export();
	assert.deepEqual(memories, before.memories);
	assert.deepEqual(messages.filter(({ id }) => id !== again), before.messages);
	assert.deepEqual(recall(store, "提交信息怎么写").map(({ content }) => content).sort(), ["提交信息写英文", "提交信息用英文，一句话"].sort());
	assert.deepEqual(store.habits(), []);
	writeSync(1, "flow done\n");
}

async function dreamAtOnce(file: string, stop: boolean): Promise<void> {
	const store = new MemoryStore(file);
	const retire = store.retire.bind(store);
	let retired = 0;
	store.retire = (...args) => {
		// 20 pairs make a batch. In the second one the fifth pair is merged and one of the two retired.
		if (stop && ++retired === 40 + 10) {
			writeSync(1, "merging\n");
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
		}
		retire(...args);
	};
	const mergePairs = scripted(({ records }) => ({
		operations: records.flatMap((host: any) => {
			const port = records.find(({ content }: any) => content === host.content.replaceAll("host", "port"));
			return port && port !== host ? [{ merge: [host.id, port.id], kind: "fact", content: `${host.content} + ${port.content}` }] : [];
		}),
	}));
	writeSync(1, JSON.stringify(await dream(store, mergePairs, never)));
}

if (process.argv[2] === "flow") await flow();
else await dreamAtOnce(process.argv[3]!, process.argv[4] === "stop");
