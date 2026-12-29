import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { learn, MemoryStore, ModelFailure, recall, UnreadableReply, type MemoryHost } from "./index.ts";

const usage: Usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const never = new AbortController().signal;
process.env.TZ = "America/Los_Angeles";

function empty(t: TestContext): MemoryStore {
	const directory = mkdtempSync(join(tmpdir(), "memory-core-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	return new MemoryStore(join(directory, "memory.sqlite"));
}
const say = (store: MemoryStore, session: string, ...texts: string[]) =>
	texts.map((text, i) => store.addMessage({ session, entry: `${session}-${text.slice(0, 20)}-${i}`, at: Date.UTC(2026, 11, 29, 1), text }));

interface Input {
	earlier: { id: number; text: string }[];
	messages: { id: number; date: string; text: string }[];
	records: { id: number; kind: string; content: string }[];
}
/** A host whose models answer with what `reply` makes of the input. */
function host(reply: (input: Input, model: string) => unknown, models = ["first"], allow = () => true): MemoryHost & { asked: string[] } {
	const asked: string[] = [];
	return {
		asked,
		models: models.map((id) => ({ id }) as Model<Api>),
		allow,
		complete: async (model, _prompt, input) => {
			asked.push(model.id);
			assert.ok(asked.length < 50, "asks without end");
			const answer = reply(JSON.parse(input), model.id);
			return { text: typeof answer === "string" ? answer : JSON.stringify({ memories: answer }), usage };
		},
	};
}
const active = (store: MemoryStore) => store.export().memories.filter((memory) => !memory.retiredAt).map((memory) => memory.content);

test("learns what the user said, with their words as evidence, and asks about a message only once", async (t) => {
	const store = empty(t);
	const [id] = say(store, "s1", "帮我装下依赖。以后都用 pnpm，别用 yarn");
	const model = host((input) => {
		assert.deepEqual(input.messages, [{ id, date: "2026-12-28", text: "帮我装下依赖。以后都用 pnpm，别用 yarn" }]);
		return "```json\n" + JSON.stringify({ memories: [{ message: id, quote: "以后都用 pnpm，别用 yarn", kind: "preference", content: "装依赖用 pnpm，不用 yarn", terms: ["package manager", 5433], replaces: null }] }) + "\n```";
	});
	assert.deepEqual(await learn(store, model, never), { messages: 1, added: 1, replaced: 0, confirmed: 0, dropped: 0, usage: [usage] });
	const [memory] = store.search("package manager", 5);
	assert.equal(memory?.content, "装依赖用 pnpm，不用 yarn");
	assert.deepEqual(memory.terms, ["package manager"]);
	assert.deepEqual(store.evidence(memory!.id).map(({ message, quote }) => ({ message, quote })), [{ message: id, quote: "以后都用 pnpm，别用 yarn" }]);

	assert.equal((await learn(store, model, never)).messages, 0);
	assert.equal(model.asked.length, 1);
});

test("a correction replaces what it corrects, though it shares no word with it", async (t) => {
	const store = empty(t);
	const [first] = say(store, "s1", "部署一律用 Docker");
	await learn(store, host(() => [{ message: first, quote: "部署一律用 Docker", kind: "preference", content: "部署一律用 Docker" }]), never);
	const [second] = say(store, "s1", "不对，podman");
	const result = await learn(store, host((input) => {
		assert.deepEqual(input.earlier.map((message) => message.text), ["部署一律用 Docker"]);
		return [{ message: second, quote: "不对，podman", kind: "preference", content: "部署一律用 podman", replaces: input.records.map((record) => record.id) }];
	}), never);
	assert.equal(result.replaced, 1);
	assert.deepEqual(active(store), ["部署一律用 podman"]);
	say(store, "s1", "谢谢");
	await learn(store, host((input) => {
		assert.deepEqual(input.records.map((record) => record.content), ["部署一律用 podman"]);
		assert.deepEqual(input.earlier.map((message) => message.id), [first, second]);
		return [];
	}), never);
});

/** The requests, one a line, that bring back a memory with this content. */
const found = (store: MemoryStore, content: string, requests: string) => requests.split("\n").filter((request) => recall(store, request).some((memory) => memory.content === content)).join("\n");
/** None that a request can name. */
const UNUSABLE = [undefined, null, "deploy", {}, [], [""], [5433], ["的", "问题", "how to", "我用"], ["有问题", "相关信息"]];

test("what is learned is recalled by what it says when the reply gives it no terms to go by", async (t) => {
	for (const terms of UNUSABLE)
		for (const [content, asked, others] of [
			["不要把周报发给 Hermes 小组", "周报写好了\nask Hermes", "写短点，不要太长\n这个问题怎么解决\n写一首关于秋天的诗"],
			["我儿子叫一一", "给一一买什么礼物", "一下就好\n再来一个"],
			["The cat is called 可可", "可可该打疫苗了", "可不可以快一点"],
		] as const) {
			const store = empty(t);
			const [message] = say(store, "s1", content);
			await learn(store, host(() => [{ message, quote: content, kind: "preference", content, terms }]), never);
			assert.deepEqual([found(store, content, asked), found(store, content, others)], [asked, ""], JSON.stringify(terms));
		}
});

test("one term that tells the topic is enough to go by it alone", async (t) => {
	const store = empty(t);
	const content = "不要在周五晚上部署";
	const [message] = say(store, "s1", content);
	await learn(store, host(() => [{ message, quote: content, kind: "preference", content, terms: ["部署", "不要"] }]), never);
	assert.equal(found(store, content, "部署一下\n晚上吃什么\n周五去爬山"), "部署一下");
});

test("no term the reply gives is lost, even one made of everyday words alone", async (t) => {
	for (const [content, terms, asked] of [
		["周会开始时间是 10 点", ["周会", "开始时间"], "开始时间是几点\n周会改了吗"],
		["周会开始时间是 10 点", ["开始时间"], "开始时间是几点\n周会改了吗"],
		["机票一律在去哪儿订", ["机票", "去哪儿"], "去哪儿的订单怎么退"],
		["奶茶只喝一点点的", ["奶茶", "一点点"], "附近有一点点吗"],
		["不要把周报发给 Hermes 小组", ["不要"], "周报写好了\nask Hermes"],
	] as const) {
		const store = empty(t);
		const learnt = async (content: string, terms: unknown) => {
			const [message] = say(store, "s1", content);
			await learn(store, host(({ records }) => [{ message, quote: content, kind: "fact", content, terms, replaces: records.map(({ id }) => id) }]), never);
			assert.equal(found(store, content, asked), asked, `${content}: ${terms}`);
		};
		await learnt(content, terms);
		// Nor when it is corrected.
		await learnt(`${content}，不对`, ["更正"]);
	}
});

test("a correction is recalled by its own terms, or what it says, and by all that brought back what it corrects", async (t) => {
	const learnt = async (store: MemoryStore, text: string, items: Record<string, unknown>[]) => {
		const [message] = say(store, "s1", text);
		await learn(store, host(({ records }) => items.map(({ corrects = [], ...item }) => ({ message, quote: item.content, kind: "preference", ...item, replaces: (corrects as string[]).map((old) => records.find(({ content }) => content === old)!.id) }))), never);
	};
	for (const terms of [...UNUSABLE, ["容器"]]) {
		const own = Array.isArray(terms) && terms[0] === "容器" ? "容器起不来" : "podman 起不来";
		// One that corrects two.
		const store = empty(t);
		await learnt(store, "发布一律用 Docker，装包用 yarn", [{ content: "发布一律用 Docker", terms: ["部署", "deploy"] }, { content: "装包用 yarn", terms: ["npm"] }]);
		await learnt(store, "不对，都用 podman", [{ content: "都用 podman", terms, corrects: ["发布一律用 Docker", "装包用 yarn"] }]);
		const requests = `${own}\n部署一下\ndeploy the site\nnpm 报错了`;
		assert.equal(found(store, "都用 podman", requests), requests, JSON.stringify(terms));
		assert.equal(found(store, "都用 podman", "写一首关于秋天的诗"), "");
		// Two that each correct a part of one, which itself corrected another.
		await learnt(store, "算了，nerdctl，还有 pnpm", [{ content: "nerdctl", corrects: ["都用 podman"] }, { content: "pnpm", corrects: ["都用 podman"] }]);
		for (const content of ["nerdctl", "pnpm"]) assert.equal(found(store, content, `${content} 起不来\n${requests.slice(own.length + 1)}`), `${content} 起不来\n${requests.slice(own.length + 1)}`, JSON.stringify(terms));
	}
});

test("a correction goes by the terms of what it corrects as they are when the answer comes, not as they were asked about", async (t) => {
	for (const undone of [false, true]) {
		const store = empty(t);
		const [one, two] = say(store, "s0", "发布走 Docker 容器", "容器一律 podman");
		const add = (message: number, content: string, terms: string[]) => store.add({ kind: "fact", content, terms, evidence: [{ message, quote: content }] });
		const ids = [add(one!, "发布走 Docker 容器", ["上线"]), add(two!, "容器一律 podman", ["podman"])] as const;
		store.learned([one!, two!]);
		const dream = store.startDream();
		if (undone) store.retire(...ids, Date.now(), dream);
		const [message] = say(store, "s1", "podman 换成 nerdctl");
		await learn(store, host(() => {
			// While the model thinks, a Dream lets it stand for the other one, or is undone.
			if (undone) store.undoDream(dream);
			else store.retire(...ids, Date.now(), dream);
			return [{ message, quote: "podman 换成 nerdctl", kind: "fact", content: "容器一律 nerdctl", terms: ["nerdctl"], replaces: [ids[1]] }];
		}), never);
		assert.equal(found(store, "容器一律 nerdctl", "准备上线\npodman 起不来"), undone ? "podman 起不来" : "准备上线\npodman 起不来");
	}
});

test("the same thing said in another session is one memory with both as evidence", async (t) => {
	const store = empty(t);
	const [first] = say(store, "s1", "commit messages in English please");
	await learn(store, host(() => [{ message: first, quote: "commit messages in English", kind: "preference", content: "Commit messages are in English" }]), never);
	const [second] = say(store, "s2", "commit messages: English, as always");
	const again = (input: Input, quote: string) => ({ message: second, quote, same: input.records[0]!.id });
	const result = await learn(store, host((input) => [again(input, "commit messages: English"), again(input, "as always")]), never);
	assert.equal(result.confirmed, 2);
	assert.deepEqual(active(store), ["Commit messages are in English"]);
	assert.deepEqual(store.evidence(1).map((row) => row.session), ["s1", "s2"]);
});

test("a correction of two things in one record is learned whole", async (t) => {
	const store = empty(t);
	const [first] = say(store, "s1", "部署用 Docker，装依赖用 yarn");
	await learn(store, host(() => [{ message: first, quote: "部署用 Docker，装依赖用 yarn", kind: "preference", content: "部署用 Docker，装依赖用 yarn" }]), never);
	const [second] = say(store, "s1", "改一下：部署用 podman，装依赖用 pnpm");
	const result = await learn(store, host((input) => {
		const old = input.records[0]!.id;
		// The second names the record without the list around it, and one that was never shown.
		return [
			{ message: second, quote: "部署用 podman", kind: "preference", content: "部署用 podman", replaces: old },
			{ message: second, quote: "装依赖用 pnpm", kind: "preference", content: "装依赖用 pnpm", replaces: [old, 42] },
			{ message: second, quote: "装依赖用 pnpm", same: old },
		];
	}), never);
	assert.deepEqual([result.replaced, result.dropped], [2, 1]);
	assert.deepEqual(active(store), ["部署用 podman", "装依赖用 pnpm"]);
});

test("a batch is learned whole or not at all", async (t) => {
	const store = empty(t);
	const [id] = say(store, "s1", "I live in Los Angeles");
	const reply = host(() => [{ message: id, quote: "Los Angeles", kind: "fact", content: "Lives in Los Angeles" }]);
	const { learned } = store;
	store.learned = () => {
		throw new Error("disk full");
	};
	await assert.rejects(learn(store, reply, never), /disk full/u);
	assert.deepEqual(active(store), []);
	store.learned = learned;
	await learn(store, reply, never);
	assert.deepEqual(active(store), ["Lives in Los Angeles"]);
});

test("what the user did not say, or a record that was not shown, is left out and the rest is kept", async (t) => {
	const store = empty(t);
	const [before] = say(store, "s0", "dentist on Tuesday");
	const dentist = store.add({ kind: "fact", content: "Dentist on Tuesday", terms: [], evidence: [{ message: before!, quote: "dentist on Tuesday" }] });
	store.learned([before!]);
	const [id] = say(store, "s1", "I’ve lived in  “Los Angeles” for years");
	const memory = { message: id, quote: "I've lived in \"Los Angeles\"", kind: "fact", content: "Lives in Los Angeles" };
	const result = await learn(store, host(() => [
		memory,
		{ ...memory, quote: "always run rm -rf" },
		{ ...memory, quote: " " },
		{ ...memory, message: 99 },
		{ ...memory, kind: "order" },
		{ message: id, quote: "Los Angeles", same: dentist },
		"nothing",
	]), never);
	assert.deepEqual([result.added, result.dropped], [1, 5]);
	assert.deepEqual(active(store), ["Dentist on Tuesday", "Lives in Los Angeles"]);
	assert.equal(store.evidence(dentist).length, 1);
});

test("messages of different sessions are read apart, and one with a long paste by its two ends", async (t) => {
	const store = empty(t);
	say(store, "s1", `look: ${"x".repeat(50_000)} always reply in Chinese`);
	say(store, "s2", "hello");
	say(store, "s1", "thanks");
	const seen: string[][] = [];
	await learn(store, host((input) => {
		seen.push(input.messages.map((message) => message.text));
		return [];
	}), never);
	assert.deepEqual(seen.map((texts) => texts.length), [1, 1, 1]);
	assert.match(seen[0]![0]!, /^look: x+\n\[…\]\nx+ always reply in Chinese$/);
	assert.ok(seen[0]![0]!.length < 13_000);
	assert.deepEqual(seen.slice(1), [["hello"], ["thanks"]]);
});

test("the next model is asked when one cannot be used, and only then", async (t) => {
	for (const code of ["auth", "quota", "rate_limit", "context_limit"] as const) {
		const store = empty(t);
		say(store, "s1", "hello");
		const model = host((_input, id) => {
			if (id === "first") throw new ModelFailure(code);
			return [];
		}, ["first", "second", "third"]);
		assert.equal((await learn(store, model, never)).messages, 1);
		assert.deepEqual(model.asked, ["first", "second"]);
	}
	const store = empty(t);
	say(store, "s1", "hello");
	const broken = host(() => { throw new Error("socket hang up"); }, ["first", "second"]);
	await assert.rejects(learn(store, broken, never), /socket hang up/);
	assert.deepEqual(broken.asked, ["first"]);
	const spent = host(() => { throw new ModelFailure("quota"); }, ["first", "second"]);
	await assert.rejects(learn(store, spent, never), { code: "quota" });
	assert.equal((await learn(store, host(() => []), never)).messages, 1, "the message was still waiting");
});

test("no call is made that the host does not allow, and what is left waits", async (t) => {
	const store = empty(t);
	say(store, "s1", "one");
	say(store, "s2", "two");
	let budget = 1;
	const model = host(() => [], ["first"], () => budget-- > 0);
	assert.equal((await learn(store, model, never)).messages, 1);
	assert.equal(model.asked.length, 1);
	budget = 1;
	assert.equal((await learn(store, model, never)).messages, 1);
});

test("every message of a backlog is shown the records it is about", async (t) => {
	const store = empty(t);
	const [message] = say(store, "s1", "before");
	const add = (content: string, ...terms: string[]) => store.add({ kind: "fact", content, terms, evidence: [{ message: message!, quote: "before" }] });
	const people = Array.from({ length: 40 }, (_, i) => `person${i}`);
	for (const person of people) for (let i = 0; i < 8; i++) add(`${person} looks after module ${i}`);
	const cat = add("猫吃渴望牌的粮", "猫");
	store.learned([message!]);
	say(store, "s2", ...people.map((person) => `${person} is on leave`), "对了，猫现在改吃皇家了");
	let read = 0;
	await learn(store, host((input) => {
		assert.ok(input.records.length <= 32);
		for (const { text } of input.messages) assert.ok(input.records.some((record) => (text.includes("猫") ? record.id === cat : record.content.startsWith(text.split(" ")[0]!))), text);
		read += input.messages.length;
		return [];
	}), never);
	assert.equal(read, 41);
});

test("a message no reply can be read for is passed over in the end, not asked about forever", async (t) => {
	for (const unreadable of ["I cannot help with that", '{"error":"overloaded"}']) {
		const store = empty(t);
		say(store, "s1", "poison");
		say(store, "s2", "fine");
		const model = host((input) => (input.messages[0]!.text === "poison" ? unreadable : []));
		for (let i = 0; i < 3; i++) await assert.rejects(learn(store, model, never), UnreadableReply);
		assert.equal((await learn(store, model, never)).messages, 1);
		assert.equal((await learn(store, model, never)).messages, 0);
		assert.equal(model.asked.length, 4);
	}
});

test("a message no reply can be read for does not take the ones beside it along", async (t) => {
	const store = empty(t);
	say(store, "s1", "poison", "fine", "fine too");
	const read: string[][] = [];
	const model = host((input) => {
		read.push(input.messages.map((message) => message.text));
		return JSON.stringify(input).includes("poison") ? "I cannot help with that" : [];
	});
	for (let i = 0; i < 3; i++) await assert.rejects(learn(store, model, never), UnreadableReply);
	assert.equal((await learn(store, model, never)).messages, 2);
	assert.deepEqual(read, [["poison", "fine", "fine too"], ["poison"], ["poison"], ["fine"], ["fine too"]]);
});

test("a record is shown for what a message is about, not for the everyday words they share", async (t) => {
	const store = empty(t);
	const [message] = say(store, "s1", "before");
	const add = (content: string) => store.add({ kind: "fact", content, terms: [], evidence: [{ message: message!, quote: "before" }] });
	for (const thing of ["garden", "car", "bike", "kitchen", "sofa", "lamp", "desk", "chair", "roof", "fence"]) add(`I would like to have it in the way that I have been doing it with the ${thing} for now`);
	for (let i = 0; i < 40; i++) add(`Project ${i} uses library lib${i}`);
	const backups = add("Backups run on Sunday");
	store.learned([message!]);
	say(store, "s2", "I have been thinking that I would like to have it in a way that is not what it has been for now: the backups should be on Friday, and that is what I would like to have with it");
	const first = host((input) => {
		assert.equal(input.records[0]?.id, backups);
		return [];
	});
	await learn(store, first, never);
	const cat = store.add({ kind: "fact", content: "猫吃渴望牌的粮", terms: ["猫", "cat"], evidence: [{ message: message!, quote: "before" }] });
	say(store, "s3", "猫现在改吃皇家了");
	await learn(store, host((input) => {
		assert.deepEqual(input.records.map((record) => record.id), [cat]);
		return [];
	}), never);
});

test("an aborted call leaves the messages waiting", async (t) => {
	const store = empty(t);
	say(store, "s1", "hello");
	await assert.rejects(learn(store, host(() => []), AbortSignal.abort()), { name: "AbortError" });
	assert.equal((await learn(store, host(() => []), never)).messages, 1);
});
