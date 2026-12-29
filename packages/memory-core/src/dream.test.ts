import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { dream, explain, learn, MemoryStore, preview, recall, type MemoryHost, type MemoryKind } from "./index.ts";
import { LATER, LIVED } from "./test-lived.ts";

const usage: Usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const never = new AbortController().signal;
process.env.TZ = "America/Los_Angeles";
const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 11, 1);

function empty(t: TestContext) {
	const directory = mkdtempSync(join(tmpdir(), "memory-core-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const store = new MemoryStore(join(directory, "memory.sqlite"));
	let day = 0;
	/** Each said a day after the one before, in a session of its own. */
	const add = (content: string, terms: string[] = [], kind: MemoryKind = "preference") => {
		const at = START + ++day * DAY;
		const message = store.addMessage({ session: `s${day}`, entry: "e1", at, text: content });
		store.learned([message]);
		return store.add({ kind, content, terms, evidence: [{ message, quote: content }] }, at);
	};
	return { store, add };
}

type Record_ = { id: number; kind: string; content: string; said: string };
/** What a record is about in these tests: the word it begins with, or the first two Chinese characters. */
const about = (content: string) => /^\w+|^../u.exec(content)![0];
/** A host that answers with the operations `reply` makes of the records it is shown, told apart by what they are about. */
function host(reply: (groups: Record_[][]) => unknown, allow = () => true): MemoryHost & { asked: string[][]; apart: string[][] } {
	const asked: string[][] = [];
	/** The pairs it was told to leave side by side. */
	const told: string[][] = [];
	return {
		asked,
		apart: told,
		models: [{ id: "first" } as Model<Api>],
		allow,
		complete: async (_model, _prompt, input) => {
			const { records, apart } = JSON.parse(input) as { records: Record_[]; apart: number[][] };
			asked.push(records.map(({ content }) => content));
			told.push(...apart.map((pair) => pair.map((id) => records.find((record) => record.id === id)!.content)));
			assert.ok(asked.length < 12, "asks without end");
			assert.ok(records.length <= 40);
			const operations = reply([...new Set(records.map(({ content }) => about(content)))].map((subject) => records.filter(({ content }) => about(content) === subject)));
			return { text: typeof operations === "string" ? operations : JSON.stringify({ operations }), usage };
		},
	};
}
const active = (store: MemoryStore) => store.export().memories.filter((memory) => !memory.retiredAt).map((memory) => memory.content);
/** All there is but the list of Dreams, which keeps the undone ones. */
const contents = (store: MemoryStore) => ({ ...store.export(), dreams: [] });

const commit = ["提交信息", "commit message", "git"];
const deploy = ["部署", "deploy"];
const pairs = (groups: Record_[][]) => groups.map((group) => ({ merge: group.map(({ id }) => id), kind: "preference", content: group.map(({ content }) => content).join("; ") }));
const mergeAll = (content: string) => (groups: Record_[][]) => groups.map((group) => ({ merge: group.map(({ id }) => id), kind: "preference", content }));

test("what says the same to the letter becomes one memory with all the evidence, without a model", async (t) => {
	const { store, add } = empty(t);
	add("用 pnpm", ["pnpm"]);
	add("回答用中文");
	add("用 pnpm", ["pnpm", "包管理器"]);
	const model = host(() => []);
	const result = await dream(store, model, never);
	assert.deepEqual([result?.finished, result?.merged, model.asked], [true, 1, []]);
	assert.deepEqual(active(store), ["回答用中文", "用 pnpm"]);
	const [memory] = store.search("包管理器", 1);
	assert.deepEqual(explain(store, memory!.id)!.evidence.map(({ session }) => session), ["s1", "s3"]);
	assert.deepEqual(memory!.terms, ["pnpm", "包管理器"]);
	assert.equal(await dream(store, model, never), undefined, "what is like no other is not looked at again either");
});

test("related memories are merged or retired as the model says, unrelated ones are not shown", async (t) => {
	const { store, add } = empty(t);
	add("提交信息写英文", commit);
	add("提交信息用一句话说清为什么", commit);
	const docker = add("部署用 Docker", deploy);
	const podman = add("部署改用 Podman", deploy);
	add("女儿周三上钢琴课", ["女儿", "piano lesson"]);
	const model = host(([first, second]) => {
		assert.deepEqual(second!.map(({ said }) => said), ["2026-12-03", "2026-12-04"]);
		return [
			{ merge: first!.map(({ id }) => id), kind: "preference", content: "提交信息写英文，一句话说清为什么" },
			{ retire: second![0]!.id, by: second![1]!.id },
		];
	});
	const result = await dream(store, model, never);
	assert.deepEqual(result, { id: 1, finished: true, merged: 1, retired: 1, dropped: 0, usage: [usage] });
	assert.deepEqual(model.asked, [["提交信息写英文", "提交信息用一句话说清为什么", "部署用 Docker", "部署改用 Podman"]]);
	assert.deepEqual(active(store).sort(), ["女儿周三上钢琴课", "提交信息写英文，一句话说清为什么", "部署改用 Podman"]);
	assert.equal(store.memory(docker)!.replacedBy, podman);
	assert.deepEqual(store.untidied(), []);

	assert.equal(await dream(store, model, never), undefined, "nothing is new");
	add("提交信息末尾带上 issue 号", commit);
	await dream(store, host(() => []), never);
	assert.equal(store.dreams().length, 2);
});

test("operations that do not hold are left out, and the others are carried out", async (t) => {
	const { store, add } = empty(t);
	const [a, b, c] = [add("提交信息写英文", commit), add("提交信息用一句话", commit), add("提交信息带 issue 号", commit)];
	const other = add("女儿周三上钢琴课");
	add("部署用 Docker", deploy);
	add("部署用 docker compose", deploy);
	const merged = { kind: "preference", content: "提交信息写英文，用一句话" };
	let calls = 0;
	const result = await dream(store, host(() => calls++ ? [] : [
		{ retire: c, by: a }, // said later than what is to replace it
		{ retire: a, by: a },
		{ retire: a, by: other },
		{ retire: a },
		{ ...merged, merge: [a] },
		{ ...merged, merge: [a, 99] },
		{ ...merged, merge: [a, b], content: "" },
		{ ...merged, merge: [a, b], kind: "order" },
		{ ...merged, merge: [a, a] },
		{ ...merged, merge: [] },
		{ ...merged, merge: a },
		{ retire: [a], by: b },
		{},
		null, // not counted
		{ ...merged, merge: [a, b] },
		{ ...merged, merge: [b, c] }, // b is gone by now
	]), never);
	assert.deepEqual([result?.merged, result?.retired, result?.dropped], [1, 0, 14]);
	assert.deepEqual(active(store), ["提交信息带 issue 号", "女儿周三上钢琴课", "部署用 Docker", "部署用 docker compose", "提交信息写英文，用一句话"]);
});

test("what an operation could not be carried out on, for one before it, gets another turn", async (t) => {
	// The model goes from the last version back, or merges one that has just been overtaken.
	const replies = [
		(first: number, second: number, third: number) => [{ retire: second, by: third }, { retire: first, by: second }],
		(first: number, second: number, third: number) => [{ retire: second, by: third }, { merge: [first, second], kind: "preference", content: "部署用容器" }],
	];
	for (const [reply, known] of replies.flatMap((reply) => [[reply, false], [reply, true]] as const)) {
		const { store, add } = empty(t);
		const first = add("部署用 Docker", deploy);
		if (known) await dream(store, host(() => []), never); // looked at in an earlier Dream
		const [second, third] = [add("部署改用 Podman", deploy), add("部署改用 Nomad", deploy)];
		const model = host(([group]) => (model.asked.length === 1 ? reply(first, second, third) : group!.slice(0, -1).map(({ id }) => ({ retire: id, by: third }))));
		const result = await dream(store, model, never);
		assert.deepEqual([model.asked.length, result?.retired, result?.dropped], [2, 2, 1]);
		assert.deepEqual(active(store), ["部署改用 Nomad"]);
	}
});

test("undo brings back exactly what was there before the Dream, and the next one does not do it again", async (t) => {
	const { store, add } = empty(t);
	add("用 pnpm");
	add("用 pnpm");
	add("提交信息写英文", commit);
	add("提交信息用一句话说清为什么", commit);
	add("部署用 Docker", deploy);
	add("部署改用 Podman", deploy);
	const before = contents(store);
	const found = store.search("提交信息 pnpm 部署", 10);
	const model = host(([first, second]) => [...mergeAll("提交信息写英文，一句话")([first!]), { retire: second![0]!.id, by: second![1]!.id }]);
	const { id } = (await dream(store, model, never))!;
	assert.notDeepEqual(contents(store), before);

	assert.deepEqual(store.undoDream(id), { restored: 5, kept: 0 });
	assert.deepEqual(contents(store), before);
	assert.deepEqual(store.search("提交信息 pnpm 部署", 10), found);
	assert.throws(() => store.undoDream(id), /no Dream 1 to undo/);
	const next = await dream(store, model, never);
	assert.deepEqual([next?.merged, next?.retired], [0, 0]);
	assert.deepEqual(contents(store), before);
	assert.ok(add("新的一条") > id + 6, "an id is not used again");
	await dream(store, host(() => []), never);
	assert.deepEqual(active(store).slice(0, 2), ["用 pnpm", "用 pnpm"]);
});

test("undo reaches back through several merges of one Dream", async (t) => {
	const tidied = async () => {
		const { store, add } = empty(t);
		// More than one call can show, so the last are merged with what came out of the others.
		for (let i = 0; i < 45; i++) add(`提交信息写英文 ${i}`, commit);
		const before = contents(store);
		const model = host(mergeAll("提交信息写英文"));
		const { id } = (await dream(store, model, never))!;
		assert.equal(model.asked.length, 2);
		return { store, add, before, id };
	};
	const { store, before, id } = await tidied();
	assert.deepEqual(active(store), ["提交信息写英文"]);
	const [merged] = store.search("提交信息", 1);
	assert.equal(store.evidence(merged!.id).length, 45);
	assert.deepEqual(store.undoDream(id), { restored: 45, kept: 0 });
	assert.deepEqual(contents(store), before);

	const { store: corrected, add } = await tidied();
	corrected.retire(corrected.search("提交信息", 1)[0]!.id, add("提交信息写中文"));
	assert.deepEqual(corrected.undoDream(1), { restored: 0, kept: 45 }, "what the Dream made on the way is not counted");
});

test("undo leaves alone what the user has corrected since, and learns again what they have said of the rest", async (t) => {
	const { store, add } = empty(t);
	add("提交信息写英文", commit);
	add("提交信息用一句话", commit);
	add("部署用 Docker", deploy);
	add("部署用 docker compose", deploy);
	const { id } = (await dream(store, host((groups) => groups.map((group) => ({ merge: group.map(({ id }) => id), kind: "preference", content: `${group[0]!.content}，合并` }))), never))!;
	const [commits, deploys] = [store.search("提交信息", 1)[0]!.id, store.search("部署", 1)[0]!.id];
	const correction = add("部署用 Podman", deploy);
	store.retire(deploys, correction);
	const again = store.addMessage({ session: "s9", entry: "e1", at: START + 30 * DAY, text: "提交信息老规矩" });
	store.learned([again]);
	store.addEvidence(commits, { message: again, quote: "提交信息老规矩" });

	assert.deepEqual(store.undoDream(id), { restored: 2, kept: 2 });
	assert.deepEqual(active(store), ["提交信息写英文", "提交信息用一句话", "部署用 Podman"]);
	assert.deepEqual(store.toLearn(1_000, 8).map((message) => message.id), [again]);
});

test("what a Dream makes is compared with the rest in its turn", async (t) => {
	const { store, add } = empty(t);
	// Two groups, of which the same is made.
	for (let i = 0; i < 16; i++) add(`提交信息写英文 ${i}`, commit);
	const before = contents(store);
	const model = host(mergeAll("提交信息写英文"));
	await dream(store, model, never);
	assert.deepEqual([active(store), store.habits().length, model.asked.length], [["提交信息写英文"], 1, 1]);
	assert.deepEqual(store.undoDream(1), { restored: 16, kept: 0 });
	assert.deepEqual(contents(store), before);

	// What says the same to the letter is one again without asking.
	const { store: halves, add: half } = empty(t);
	for (let i = 0; i < 4; i++) half(`提交信息写英文 ${i}`, commit);
	const once = host(([group]) => (group!.length === 4 ? [group!.slice(0, 2), group!.slice(2)].flatMap((two) => mergeAll("提交信息写英文")([two])) : []));
	await dream(halves, once, never);
	assert.deepEqual([active(halves), once.asked.length], [["提交信息写英文"], 1]);

	const { store: other, add: say } = empty(t);
	say("部署用 Docker", deploy);
	await dream(other, host(() => []), never);
	say("部署改用 Podman", deploy);
	say("部署改用 Podman", deploy);
	const second = host(() => []);
	const result = await dream(other, second, never);
	assert.deepEqual([second.asked, result?.merged], [[["部署用 Docker", "部署改用 Podman"]], 1]);
});

test("what changes while the model thinks is looked at in the same Dream", async (t) => {
	const { store, add } = empty(t);
	add("部署用 Docker", deploy);
	add("部署用 docker compose", deploy);
	let calls = 0;
	await dream(store, host(() => {
		if (++calls === 1) add("部署用 Docker", deploy);
		return [];
	}), never);
	assert.deepEqual(active(store).sort(), ["部署用 Docker", "部署用 docker compose"], "learned again to the letter");

	// An earlier Dream undone: what it had merged or retired is back, and overtaken by what this one is about.
	for (const reply of [mergeAll("部署用 Docker Compose"), ([[old, by]]: Record_[][]) => [{ retire: old!.id, by: by!.id }]]) {
		const { store: other, add: say } = empty(t);
		say("部署用 Docker", deploy);
		say("部署用 docker compose", deploy);
		await dream(other, host(reply), never);
		const podman = say("部署改用 Podman", deploy);
		const model = host(([group]) => {
			if (model.asked.length === 1) other.undoDream(1);
			return group!.filter(({ id }) => id !== podman).map(({ id }) => ({ retire: id, by: podman }));
		});
		const result = await dream(other, model, never);
		assert.deepEqual([result?.retired, result?.dropped, model.asked.map(({ length }) => length)], [2, 0, [2, 3]]);
		assert.deepEqual(active(other), ["部署改用 Podman"]);
	}
});

test("whatever overtook another is seen with it, however many are alike", async (t) => {
	const subjects = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `service${from + i}`);
	const terms = (subject: string) => [subject, "部署", "deploy", "deployment", "上线"];
	const model = () => host((groups) => groups.flatMap((group) => group.slice(0, -1).map(({ id }) => ({ retire: id, by: group.at(-1)!.id }))));
	const left = (store: MemoryStore) => active(store).filter((content) => !content.includes("Podman"));
	for (const many of [2, 5, 8, 10, 30]) {
		const { store, add } = empty(t);
		for (const tool of ["用 k8s", "用 Docker", "改用 Podman"]) for (const subject of subjects(0, many)) add(`${subject} ${tool} 部署`, terms(subject));
		const first = model();
		await dream(store, first, never);
		assert.deepEqual([left(store), store.untidied()], [[], []], `${many} at once`);
		assert.ok(first.asked.length <= many, `${many}: ${first.asked.length} calls`);
	}
	for (const daily of [1, 3, 7]) {
		const { store, add } = empty(t);
		for (const subject of subjects(0, 10)) add(`${subject} 用 Docker 部署`, terms(subject));
		await dream(store, model(), never);
		for (let i = 0; i < 10; i += daily) {
			for (const subject of subjects(i, Math.min(10, i + daily))) add(`${subject} 改用 Podman 部署`, terms(subject));
			await dream(store, model(), never);
		}
		assert.deepEqual(left(store), [], `${daily} a day`);
	}
});

/**
 * More than one call can show, all alike: 19 subjects with three versions each, and before them one memory about each
 * tool, which is most like the 19 versions that name it.
 */
function versions(add: (content: string, terms: string[]) => number) {
	const [tools, subjects] = [["docker", "k8s", "podman"], Array.from({ length: 19 }, (_, i) => `service${i}`)];
	for (const content of ["周报用中文", "周报用中文写"]) add(content, ["周报"]);
	for (const tool of tools) add(`${tool} 部署`, deploy);
	const ids = tools.map((tool) => subjects.map((subject) => add(`${subject} ${tool} 部署`, deploy)));
	return { tools, subjects, ids };
}

test("what overtook another is seen with it, in whatever words it was said", async (t) => {
	for (const daily of [Object.keys(LATER).length, 1]) {
		const { store, add } = empty(t);
		const subject = new Map<number, string>();
		for (const [name, [content, ...terms]] of Object.entries(LIVED)) subject.set(add(content, terms), name);
		const seen = new Set<string>();
		/** Finds the two of one subject whenever they are shown to it together. */
		const model = () => {
			const answer = host(() => []);
			const { complete } = answer;
			answer.complete = async (first, prompt, input, signal) => {
				const { records } = JSON.parse(input) as { records: Record_[] };
				for (const { id } of records) for (const other of records) if (id !== other.id && subject.get(id) === subject.get(other.id)) seen.add(subject.get(id)!);
				return complete(first, prompt, input, signal);
			};
			return answer;
		};
		const first = model();
		await dream(store, first, never);
		assert.ok(first.asked.length <= 3, `${first.asked.length} calls`);
		const later = Object.entries(LATER);
		for (let i = 0; i < later.length; i += daily) {
			for (const [name, [content, ...terms]] of later.slice(i, i + daily)) subject.set(add(content, terms), name);
			await dream(store, model(), never);
		}
		assert.deepEqual(Object.keys(LATER).filter((name) => !seen.has(name)), [], `${daily} a day`);
	}

	const { store, add } = empty(t);
	add("回答先给结论，再给理由，不要寒暄", ["回答", "answer", "结论", "conclusion", "风格", "style"]);
	for (let i = 0; i < 5; i++) add(`别的事 ${i}`);
	add("回复要简短，结论放最前面，细节只在我问的时候再说", ["回复", "reply", "简短", "concise", "结论", "格式"]);
	add("lead with the answer, skip the pleasantries", ["answer", "回答", "tone", "语气"]);
	await dream(store, host((groups) => [{ merge: groups.flat().filter(({ content }) => !content.startsWith("别的事")).map(({ id }) => id), kind: "preference", content: "先给结论，简短，不寒暄" }]), never);
	assert.deepEqual(store.habits().map(({ content, sessions }) => [content, sessions]), [["先给结论，简短，不寒暄", 3]]);
});

test("no memory counts as looked at before it was shown with those most like it", async (t) => {
	for (const known of [false, true]) {
		const { store, add } = empty(t);
		const { tools, subjects, ids } = versions(add);
		if (known) store.tidied(ids.flat());
		const model = host(() => []);
		await dream(store, model, never);
		const together = (contents: string[]) => model.asked.some((shown) => contents.every((content) => shown.includes(content)));
		assert.deepEqual(tools.filter((tool) => !together([`${tool} 部署`, ...subjects.map((subject) => `${subject} ${tool} 部署`)])), []);
		if (!known) assert.deepEqual(subjects.filter((subject) => !together(tools.map((tool) => `${subject} ${tool} 部署`))), []);
	}
});

test("a new memory is shown with all that is known of its subject, though they are many", async (t) => {
	const { store, add } = empty(t);
	const rules = ["写英文", "一句话说清为什么", "带上 issue 号", "开头用动词", "不超过 72 个字符", "正文写影响范围", "不要加 emoji", "按 Conventional Commits 写", "末尾带 Co-Authored-By", "破坏性改动写 BREAKING CHANGE", "引用相关的 PR", "不写文件名", "修 bug 时写复现步骤", "改配置时写原值", "合并前压成一条", "不用过去式"];
	for (const rule of rules) add(`提交信息${rule}`, commit);
	await dream(store, host(() => []), never);
	add("提交信息换个写法，之前那条作废", commit);
	const model = host(() => []);
	await dream(store, model, never);
	assert.deepEqual(model.asked.map((shown) => shown.length), [rules.length + 1]);
});

test("what was said on one day is shown in the order it was said", async (t) => {
	const { store } = empty(t);
	const at = (hour: number, content: string) => {
		const message = store.addMessage({ session: "s1", entry: content, at: START + hour * 60 * 60 * 1000, text: content });
		store.learned([message]);
		store.add({ kind: "preference", content, terms: deploy, evidence: [{ message, quote: content }] });
	};
	at(9, "部署改用 Podman");
	at(3, "部署用 Docker");
	at(9, "部署只用 Podman");
	const model = host(([group]) => (group!.length === 3 ? [{ retire: group![1]!.id, by: group![2]!.id }] : []));
	await dream(store, model, never);
	assert.deepEqual(model.asked[0], ["部署用 Docker", "部署改用 Podman", "部署只用 Podman"]);
	assert.deepEqual(active(store), ["部署用 Docker", "部署只用 Podman"], "said at the same time, either may stand for the other");
});

test("a merged memory is recalled by all that recalled one of its parts", async (t) => {
	const { store, add } = empty(t);
	add("提交信息写英文", ["提交信息", "commit message"]);
	add("提交信息用一句话说清为什么", ["提交信息", "git"]);
	await dream(store, host(mergeAll("提交信息写英文，一句话")), never);
	for (const request of ["写个提交信息", "a commit message for this", "git 怎么撤回"]) assert.deepEqual(recall(store, request).map(({ content }) => content), ["提交信息写英文，一句话"], request);
});

test("a memory is recalled by all that recalled what a Dream retired for it, until that is undone", async (t) => {
	const { store, add } = empty(t);
	const docker = add("一律用 Docker 部署", ["部署", "deploy"]);
	const podman = add("Docker 都换成 podman", ["podman", "容器"]);
	const k8s = add("podman 换成 k8s", ["k8s"]);
	const before = contents(store);
	const recalled = () => ["部署一下", "容器起不来", "k8s 升级"].map((request) => recall(store, request).map(({ id }) => id));
	const retire = (old: number, by: number) => host((groups) => (groups.flat().some(({ id }) => id === old) ? [{ retire: old, by }] : []));
	assert.deepEqual(recalled(), [[docker], [podman], [k8s]]);
	await dream(store, retire(docker, podman), never);
	assert.deepEqual([store.search("都换成", 1), store.search("一律", 1)].map((found) => found.map(({ id }) => id)), [[podman], []], "found by what it says itself, not by what the other said");
	assert.deepEqual(recalled(), [[podman], [podman], [k8s]]);
	add("podman 的镜像放私有仓库", ["镜像"]);
	await dream(store, retire(podman, k8s), never);
	assert.deepEqual(recalled(), [[k8s], [k8s], [k8s]]);
	store.undoDream(2);
	assert.deepEqual(recalled(), [[podman], [podman], [k8s]]);
	store.undoDream(1);
	assert.deepEqual(recalled(), [[docker], [podman], [k8s]]);
	assert.deepEqual(contents(store).memories.slice(0, 3), before.memories);
});

test("a memory that took the place of another is looked at beside what that one was like", async (t) => {
	const { store, add } = empty(t);
	add("容器编排交给 compose", ["docker"]);
	add("一律用 Docker 跑服务", ["docker", "服务"]);
	await dream(store, host(() => []), never);
	add("服务都搬到 k8s", ["k8s", "服务"]);
	const model = host((groups) => (model.asked.length === 1 ? [{ retire: groups[0]![0]!.id, by: groups[1]![0]!.id }] : []));
	await dream(store, model, never);
	assert.deepEqual(model.asked, [["一律用 Docker 跑服务", "服务都搬到 k8s"], ["容器编排交给 compose", "服务都搬到 k8s"]]);
});

test("undo does not bring back what the user had corrected before the Dream", async (t) => {
	const { store, add } = empty(t);
	const old = add("数据库端口是 5432", ["数据库", "端口"], "fact");
	store.retire(old, add("数据库端口是 5433", ["postgres"], "fact"));
	add("数据库端口只在内网开放", ["数据库", "端口"], "fact");
	const before = contents(store);
	await dream(store, host(mergeAll("数据库端口是 5433，只在内网开放")), never);
	assert.deepEqual(store.undoDream(1), { restored: 2, kept: 0 });
	assert.deepEqual(contents(store), before);
});

test("a Dream that a later one built on is undone after that one, and then exactly", async (t) => {
	const { store, add } = empty(t);
	add("提交信息写英文", commit);
	add("提交信息用一句话", commit);
	const before = contents(store);
	await dream(store, host(mergeAll("提交信息写英文，一句话")), never);
	const [merged] = store.search("提交信息", 1);

	// The second retires something new for what the first made, or merges the two.
	for (const second of ["retire", "merge"]) {
		const latest = store.addMessage({ session: "s9", entry: second, at: START + 30 * DAY, text: "提交信息老规矩" });
		store.learned([latest]);
		const between = contents(store);
		const extra = add(`提交信息写中文 ${second}`, commit);
		store.addEvidence(merged!.id, { message: latest, quote: "提交信息老规矩" });
		const { id } = (await dream(store, host((groups) => (second === "retire" ? [{ retire: extra, by: merged!.id }] : mergeAll("提交信息写英文，简短")(groups))), never))!;
		assert.throws(() => store.undoDream(1), new RegExp(`undo Dream ${id} first`, "u"));
		assert.equal(store.undoDream(id, START + 29 * DAY).kept, 0);
		assert.ok(contents(store).memories.length > between.memories.length);
	}
	store.undoDream(1);
	assert.deepEqual(contents(store).memories.slice(0, 2), before.memories);
});

test("a Dream is undone without a later one that only named the same memory", async (t) => {
	const { store, add } = empty(t);
	const later = (groups: Record_[][]) => groups.map((group) => ({ retire: group[0]!.id, by: group.at(-1)!.id }));
	add("部署用 Docker", deploy);
	const podman = add("部署改用 Podman", deploy);
	const before = contents(store);
	await dream(store, host(later), never);
	add("部署试试 Nomad", deploy);
	const again = store.addMessage({ session: "s9", entry: "e1", at: START + 30 * DAY, text: "还是用 Podman 部署" });
	store.learned([again]);
	store.addEvidence(podman, { message: again, quote: "还是用 Podman 部署" });
	await dream(store, host(later), never);
	assert.deepEqual(active(store), ["部署改用 Podman"]);
	assert.deepEqual(store.undoDream(1), { restored: 1, kept: 0 });
	assert.deepEqual(active(store), ["部署用 Docker", "部署改用 Podman"]);
	store.undoDream(2);
	assert.deepEqual(contents(store).memories[0], before.memories[0]);
});

test("what an undo took apart no Dream puts together again, until the user says one of them again", async (t) => {
	const retire = (groups: Record_[][]) => groups.flatMap((group) => (group.length > 1 ? [{ retire: group[0]!.id, by: group.at(-1)!.id }] : []));
	const cases: [string[], (groups: Record_[][]) => unknown][] = [
		[["部署用 Docker", "部署改用 Podman"], retire],
		[["提交信息写英文", "提交信息用英文"], mergeAll("提交信息一律英文")],
		[["用 pnpm", "用 pnpm"], () => []],
	];
	for (const [texts, reply] of cases) {
		const { store, add } = empty(t);
		const [first] = texts.map((text) => add(text));
		await dream(store, host(reply), never);
		assert.equal(active(store).length, 1);
		store.undoDream(1, START + 20 * DAY);
		const model = host(reply);
		assert.equal((await dream(store, model, never))?.finished, true);
		assert.deepEqual([active(store), model.apart], [texts, [texts]]);

		// What they had said before they undid it, and is learned only now, does not count.
		for (const [day, left] of [[19, 2], [21, 1]] as const) {
			const message = store.addMessage({ session: `s${day}`, entry: "e1", at: START + day * DAY, text: "老规矩" });
			store.learned([message]);
			store.addEvidence(first!, { message, quote: "老规矩" });
			await dream(store, host(reply), never);
			assert.equal(active(store).length, left, `${texts[0]}, day ${day}`);
		}
	}

	// Nor by way of something made of one of them and of what was said before the undo, whichever of these two came first.
	for (const first of [true, false]) {
		const { store, add } = empty(t);
		const third = first ? add("英文提交信息", commit) : 0;
		const [one, other] = [add("提交信息写英文", commit), add("提交信息用英文", commit)];
		const merge = (...ids: number[]) => host(() => (ids.every((id) => store.inUse(id)) ? [{ merge: ids, kind: "preference", content: "提交信息一律英文" }] : []));
		await dream(store, merge(one, other), never);
		store.undoDream(1, START + 20 * DAY);
		await dream(store, merge(one, third || add("英文提交信息", commit)), never);
		const made = store.memory(one)!.replacedBy!;
		add("提交信息带 issue 号", commit);
		const result = await dream(store, merge(made, other), never);
		assert.deepEqual([result?.merged, store.inUse(made), store.inUse(other)], [0, true, true], `${first}`);
	}

	// Two Dreams that each retired one for the same memory: whichever is undone first, the three stand side by side.
	for (const order of [[1, 2], [2, 1]]) {
		const { store, add } = empty(t);
		const [docker, podman] = [add("部署用 Docker", deploy), add("部署改用 Podman", deploy)];
		await dream(store, host(() => [{ retire: docker, by: podman }]), never);
		const k8s = add("部署改用 k8s", deploy);
		const message = store.addMessage({ session: "s9", entry: "e1", at: START + 10 * DAY, text: "还是用 Podman" });
		store.addEvidence(podman, { message, quote: "还是用 Podman" });
		await dream(store, host(() => (store.inUse(k8s) ? [{ retire: k8s, by: podman }] : [])), never);
		for (const [i, id] of order.entries()) store.undoDream(id, START + (20 + i) * DAY);
		const old = add("部署用 podman", deploy); // said before the undo, and part of neither
		assert.deepEqual([[docker, podman], [k8s, podman], [docker, k8s], [old, podman]].map((pair) => store.apart(pair)), [true, true, true, false], `${order}`);
		await dream(store, host(() => [{ retire: docker, by: k8s }]), never);
		assert.ok(store.inUse(docker));
	}
});

test("an undo keeps apart what the Dream had put together and nothing else, and the model is told of it", async (t) => {
	// The model is told of the pairs an undo took apart, and of no others.
	const { store: told, add: note } = empty(t);
	const [before, , after] = ["部署用 Docker", "部署前先跑测试", "部署改用 Podman"].map((content) => note(content, deploy));
	await dream(told, host(() => [{ retire: before, by: after }]), never);
	told.undoDream(1, START + 20 * DAY);
	const model = host(() => []);
	await dream(told, model, never);
	assert.deepEqual([model.asked.length, model.apart], [1, [["部署用 Docker", "部署改用 Podman"]]]);

	// What went into one of them only in a later Dream, undone as well, was never put together with the other.
	const { store: three, add: tell } = empty(t);
	const [docker, podman, nomad] = ["部署用 Docker", "部署改用 Podman", "部署试试 Nomad"].map((content) => tell(content, deploy)) as [number, number, number];
	const replies = [[{ retire: docker, by: podman }], [{ merge: [podman, nomad], kind: "preference", content: "部署用 Podman 或 Nomad" }], [{ retire: docker, by: nomad }]];
	for (const [i, operations] of replies.entries()) {
		await dream(three, host(() => (three.dreams().length === i + 1 && three.inUse(docker) && three.inUse(nomad) ? operations : [])), never);
		if (i < 2) three.undoDream(i + 1, START + (20 + i) * DAY);
	}
	assert.deepEqual(active(three), ["部署改用 Podman", "部署试试 Nomad"]);

	// What it had put into two different ones is not apart by that.
	const { store: two, add: say } = empty(t);
	const [english, , sentence] = ["提交信息写英文", "提交信息用英文", "提交信息用一句话", "提交信息一句话说清"].map((text) => say(text, commit));
	const halves = ([group]: Record_[][]) => [mergeAll("提交信息一律英文")([group!.slice(0, 2)]), mergeAll("提交信息一句话")([group!.slice(2)])].flat();
	await dream(two, host((groups) => (groups[0]!.length === 4 ? halves(groups) : [])), never);
	assert.equal(active(two).length, 2);
	two.undoDream(1);
	await dream(two, host(() => [{ retire: english, by: sentence }]), never);
	assert.ok(!two.inUse(english!));
});

test("what is said again after an undo, in a memory of its own, is tidied as ever", async (t) => {
	// To the letter or not, it overtakes the other or is one with both.
	const retire = ([group]: Record_[][]) => group!.slice(0, -1).map(({ id }) => ({ retire: id, by: group!.at(-1)!.id }));
	for (const again of ["部署用 Docker", "部署还是用回 Docker"])
		for (const reply of [retire, mergeAll(again)]) {
			const { store, add } = empty(t);
			for (const content of ["部署用 Docker", "部署改用 Podman"]) add(content, deploy);
			await dream(store, host(retire), never);
			store.undoDream(1, START + 2 * DAY);
			add(again, deploy);
			await dream(store, host(reply), never);
			assert.deepEqual(active(store), [again]);
		}
});

test("what an undo brings back is looked at beside what later Dreams have looked at", async (t) => {
	const { store, add } = empty(t);
	const last = (groups: Record_[][]) => groups.flatMap((group) => group.slice(0, -1).map(({ id }) => ({ retire: id, by: group.at(-1)!.id })));
	for (const content of ["部署用 Docker", "部署改用 Podman"]) add(content, deploy);
	await dream(store, host(last), never);
	add("部署改用 Nomad", deploy);
	await dream(store, host(() => []), never);
	store.undoDream(1);
	const model = host(last);
	await dream(store, model, never);
	assert.deepEqual(model.asked, [["部署用 Docker", "部署改用 Podman", "部署改用 Nomad"]]);
	assert.deepEqual(active(store), ["部署改用 Nomad"]);
});

test("undoing Dreams one after the other never asks for one that is undone already", async (t) => {
	const { store, add } = empty(t);
	add("提交信息写英文", commit);
	add("提交信息用一句话", commit);
	await dream(store, host(mergeAll("提交信息写英文，一句话")), never);
	add("提交信息带 issue 号", commit);
	await dream(store, host(mergeAll("提交信息写英文，一句话，带 issue 号")), never);
	store.retire(store.search("提交信息", 1)[0]!.id, add("提交信息写中文"));
	assert.deepEqual([store.undoDream(2), store.undoDream(1)], [{ restored: 0, kept: 2 }, { restored: 0, kept: 2 }]);
	assert.deepEqual(active(store), ["提交信息写中文"]);
});

test("a Dream undone while the model thinks stops there, and learning then asks again", async (t) => {
	const { store, add } = empty(t);
	for (let i = 0; i < 30; i++) for (const rule of ["first", "second"]) add(`topic${i} ${rule}${i}`, [`topic${i}`, `subject${i}`]);
	const before = contents(store);
	let calls = 0;
	const result = await dream(store, host((groups) => {
		if (++calls === 2) store.undoDream(1, START + 100 * DAY);
		return pairs(groups);
	}), never);
	assert.deepEqual([calls, result?.finished], [2, false]);
	assert.deepEqual(contents(store), before);

	// The same when what it was shown is something it made itself.
	const { store: alike, add: one } = empty(t);
	for (let i = 0; i < 45; i++) one(`提交信息写英文 ${i}`, commit);
	const all = contents(alike);
	const model = host((groups) => {
		if (model.asked.length === 2) alike.undoDream(1);
		return mergeAll("提交信息写英文")(groups);
	});
	assert.equal((await dream(alike, model, never))?.finished, false);
	assert.deepEqual([model.asked.length, contents(alike)], [2, all]);

	// An earlier Dream undone meanwhile takes away what this one, or learning, was shown.
	await dream(store, host(pairs), never);
	const [made] = store.search("topic29", 1);
	add("topic29 third29", ["topic29", "subject29"]);
	const next = await dream(store, host((groups) => {
		if (store.inUse(made!.id)) store.undoDream(2, START + 100 * DAY);
		return pairs(groups);
	}), never);
	assert.deepEqual([next?.id, next?.finished, next?.merged, next?.dropped], [3, true, 0, 10], "what is back stays apart");
	assert.ok(!store.memory(made!.id));

	const { store: other, add: say } = empty(t);
	const parts = [say("提交信息写英文", commit), say("提交信息用英文", commit)];
	await dream(other, host(mergeAll("提交信息写英文")), never);
	const message = other.addMessage({ session: "s9", entry: "e1", at: START + 30 * DAY, text: "提交信息改成中文" });
	const seen: number[][] = [];
	await learn(other, {
		models: [{ id: "first" } as Model<Api>],
		allow: () => true,
		complete: async (_model, _prompt, input) => {
			seen.push((JSON.parse(input) as { records: Record_[] }).records.map(({ id }) => id));
			if (seen.length === 1) other.undoDream(1);
			return { text: JSON.stringify({ memories: [{ message, quote: "提交信息改成中文", kind: "preference", content: "提交信息写中文", replaces: seen.at(-1) }] }), usage };
		},
	}, never);
	assert.deepEqual(seen.map((ids) => ids.sort()), [[3], parts]);
	assert.deepEqual(active(other), ["提交信息写中文"]);
});

test("a Dream that was cut off goes on as the same Dream, without asking about the first batch again", async (t) => {
	const { store, add } = empty(t);
	const lone = add("回答用中文");
	for (let i = 0; i < 30; i++) for (const rule of ["first", "second"]) add(`topic${i} ${rule}${i}`, [`topic${i}`, `subject${i}`]);
	const before = contents(store);
	let calls = 0;
	const model = host((groups) => {
		if (++calls === 2) throw new Error("socket hang up");
		return pairs(groups);
	});
	await assert.rejects(dream(store, model, never), /socket hang up/);
	assert.equal(active(store).length, 1 + 40, "the first batch, 20 pairs, is settled");
	assert.ok(!store.untidied().some(({ id }) => id === lone), "one like no other is not looked at with every batch");
	await assert.rejects(dream(store, model, AbortSignal.abort()), { name: "AbortError" });
	const held = await dream(store, host(() => [], () => false), never);
	assert.deepEqual([held?.id, held?.finished], [1, false]);

	const result = await dream(store, model, never);
	assert.deepEqual([result?.id, result?.finished, result?.merged], [1, true, 10]);
	assert.deepEqual(active(store).sort(), ["回答用中文", ...Array.from({ length: 30 }, (_, i) => `topic${i} first${i}; topic${i} second${i}`)].sort());
	assert.deepEqual(model.asked[2], model.asked[1]);
	assert.equal(new Set([...model.asked[0]!, ...model.asked[2]!].flat()).size, 60);
	store.undoDream(1);
	assert.deepEqual(contents(store), before);
});

test("a Dream killed once all is tidied is still the one to finish, or to undo", async (t) => {
	for (const undo of [false, true]) {
		const { store, add } = empty(t);
		add("提交信息写英文", commit);
		add("提交信息用一句话", commit);
		const { finishDream } = store;
		store.finishDream = () => {
			throw new Error("killed");
		};
		await assert.rejects(dream(store, host(() => []), never), /killed/);
		store.finishDream = finishDream;
		assert.deepEqual(store.untidied(), []);
		if (undo) {
			store.undoDream(1);
			add("回答用中文");
		}
		const result = await dream(store, host(() => []), never);
		assert.deepEqual([result?.id, result?.finished], [undo ? 2 : 1, true]);
	}
});

test("a group no reply can be read for is asked about twice, then left as it is", async (t) => {
	const { store, add } = empty(t);
	add("提交信息写英文", commit);
	add("提交信息用一句话", commit);
	const before = contents(store);
	const model = host(() => "I would rather not");
	const result = await dream(store, model, never);
	assert.deepEqual([result?.finished, result?.merged, model.asked.length], [true, 0, 2]);
	assert.deepEqual(contents(store), before);
	assert.equal(await dream(store, model, never), undefined);
});

test("each batch no reply can be read for is asked about once more", async (t) => {
	const { store, add } = empty(t);
	for (let i = 0; i < 60; i++) add(`提交信息规则 ${i}`, commit);
	let calls = 0;
	const model = host(() => (++calls % 2 ? "I would rather not" : []));
	const result = await dream(store, model, never);
	assert.deepEqual([model.asked.length % 2, result?.usage.length], [0, model.asked.length / 2]);
	for (let i = 0; i < model.asked.length; i += 2) assert.deepEqual(model.asked[i], model.asked[i + 1]);
});

test("what the user says again while the model thinks is asked about as it is now", async (t) => {
	const { store, add } = empty(t);
	const docker = add("部署用 Docker", deploy);
	add("部署改用 Podman", deploy);
	const model = host(([group]) => {
		if (model.asked.length === 1) {
			const message = store.addMessage({ session: "s9", entry: "e1", at: START + 40 * DAY, text: "部署还是用 Docker 吧" });
			store.learned([message]);
			store.addEvidence(docker, { message, quote: "部署还是用 Docker 吧" });
		}
		return [{ retire: group![0]!.id, by: group![1]!.id }];
	});
	const result = await dream(store, model, never);
	assert.deepEqual([model.asked.length, result?.retired, result?.dropped], [2, 1, 0]);
	assert.deepEqual(active(store), ["部署用 Docker"]);
});

test("what the user says while the model thinks is not lost to an answer about how it was before", async (t) => {
	const { store, add } = empty(t);
	const first = add("部署用 Docker", deploy);
	add("部署用 docker compose", deploy);
	let calls = 0;
	const result = await dream(store, host((groups) => {
		if (++calls === 1) store.retire(first, add("部署用 Podman", deploy));
		return calls === 1 ? mergeAll("部署用 Docker Compose")(groups) : [];
	}), never);
	assert.deepEqual([calls, result?.merged], [2, 0]);
	assert.deepEqual(active(store), ["部署用 docker compose", "部署用 Podman"]);

	// And the other way round: a Dream that merges what a correction is about.
	const { store: other, add: say } = empty(t);
	const [a, b] = [say("提交信息写英文", commit), say("提交信息用英文", commit)];
	const message = other.addMessage({ session: "s9", entry: "e1", at: START + 30 * DAY, text: "提交信息改成中文" });
	let asked = 0;
	const learned = await learn(other, {
		models: [{ id: "first" } as Model<Api>],
		allow: () => true,
		complete: async (_model, _prompt, input) => {
			if (++asked === 1) await dream(other, host(mergeAll("提交信息写英文")), never);
			const { records } = JSON.parse(input) as { records: Record_[] };
			return { text: JSON.stringify({ memories: [{ message, quote: "提交信息改成中文", kind: "preference", content: "提交信息写中文", replaces: records.map(({ id }) => id) }] }), usage };
		},
	}, never);
	assert.deepEqual([asked, learned.replaced], [2, 1]);
	assert.deepEqual(active(other), ["提交信息写中文"]);
	assert.deepEqual([a, b].map((id) => other.memory(id)!.replacedBy), [3, 3]);
});

test("preview tells what a Dream would look at and changes nothing", (t) => {
	const { store, add } = empty(t);
	const [a, b, c, d] = [add("用 pnpm"), add("用 pnpm"), add("提交信息写英文", commit), add("提交信息用一句话", commit)];
	const fact = add("用 pnpm", [], "fact");
	const before = store.export();
	const { repeated, related } = preview(store);
	assert.deepEqual(repeated.map((group) => group.map(({ id }) => id)), [[a, b]]);
	assert.deepEqual(related.map(({ id }) => id), [a, b, c, d, fact]);
	assert.deepEqual(store.export(), before);
	for (let i = 0; i < 60; i++) add(`提交信息规则 ${i}`, commit);
	assert.equal(preview(store).related.length, 65, "all of it, not what one call can show");
});
