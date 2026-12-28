import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { dream, explain, learn, MemoryStore, preview, type MemoryHost, type MemoryKind } from "./index.ts";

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
/** A host that answers with the operations `reply` makes of the groups it is shown. */
function host(reply: (groups: Record_[][]) => unknown, allow = () => true): MemoryHost & { asked: string[][][] } {
	const asked: string[][][] = [];
	return {
		asked,
		models: [{ id: "first" } as Model<Api>],
		allow,
		complete: async (_model, _prompt, input) => {
			const groups = (JSON.parse(input) as { groups: { records: Record_[] }[] }).groups.map(({ records }) => records);
			asked.push(groups.map((group) => group.map((record) => record.content)));
			const operations = reply(groups);
			return { text: typeof operations === "string" ? operations : JSON.stringify({ operations }), usage };
		},
	};
}
const active = (store: MemoryStore) => store.export().memories.filter((memory) => !memory.retiredAt).map((memory) => memory.content);
/** All there is but the list of Dreams, which keeps the undone ones. */
const contents = (store: MemoryStore) => ({ ...store.export(), dreams: [] });

const commit = ["提交信息", "commit message", "git"];
const deploy = ["部署", "deploy"];
const mergeAll = (content: string) => (groups: Record_[][]) => groups.map((group) => ({ merge: group.map(({ id }) => id), kind: "preference", content, terms: commit }));

test("what says the same to the letter becomes one memory with all the evidence, without a model", async (t) => {
	const { store, add } = empty(t);
	add("用 pnpm", ["pnpm"]);
	add("回答用中文");
	add("用 pnpm", ["包管理器"]);
	const model = host(() => []);
	const result = await dream(store, model, never);
	assert.deepEqual([result?.finished, result?.merged, model.asked], [true, 1, []]);
	assert.deepEqual(active(store), ["回答用中文", "用 pnpm"]);
	const [memory] = store.search("包管理器", 1);
	assert.deepEqual(explain(store, memory!.id)!.evidence.map(({ session }) => session), ["s1", "s3"]);
	assert.deepEqual(memory!.terms, ["pnpm", "包管理器"]);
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
			{ merge: first!.map(({ id }) => id), kind: "preference", content: "提交信息写英文，一句话说清为什么", terms: commit },
			{ retire: second![0]!.id, by: second![1]!.id },
		];
	});
	const result = await dream(store, model, never);
	assert.deepEqual(result, { id: 1, finished: true, merged: 1, retired: 1, dropped: 0, usage: [usage] });
	assert.deepEqual(model.asked, [[["提交信息写英文", "提交信息用一句话说清为什么"], ["部署用 Docker", "部署改用 Podman"]]]);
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
	const merged = { kind: "preference", content: "提交信息写英文，用一句话", terms: commit };
	const result = await dream(store, host(() => [
		{ retire: c, by: a }, // said later than what is to replace it
		{ retire: a, by: a },
		{ retire: a, by: other },
		{ retire: a },
		{ ...merged, merge: [a] },
		{ ...merged, merge: [a, 99] },
		{ ...merged, merge: [a, b], content: "" },
		{ ...merged, merge: [a, b] },
		{ ...merged, merge: [b, c] }, // b is gone by now
	]), never);
	assert.deepEqual([result?.merged, result?.retired, result?.dropped], [1, 0, 8]);
	assert.deepEqual(active(store), ["提交信息带 issue 号", "女儿周三上钢琴课", "提交信息写英文，用一句话"]);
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
	assert.equal(await dream(store, model, never), undefined);
	assert.ok(add("新的一条") > id + 6, "an id is not used again");
	await dream(store, host(() => []), never);
	assert.deepEqual(active(store).slice(0, 2), ["用 pnpm", "用 pnpm"]);
});

test("undo reaches back through several merges of one Dream", async (t) => {
	const { store, add } = empty(t);
	// One more than a group holds, so it is merged with what came out of the others.
	for (let i = 0; i < 9; i++) add(`提交信息写英文 ${i}`, commit);
	const before = contents(store);
	const model = host(mergeAll("提交信息写英文"));
	const { id } = (await dream(store, model, never))!;
	assert.equal(model.asked.length, 2);
	assert.deepEqual(active(store), ["提交信息写英文"]);
	assert.equal(store.evidence(store.search("提交信息", 1)[0]!.id).length, 9);
	assert.deepEqual(store.undoDream(id), { restored: 9, kept: 0 });
	assert.deepEqual(contents(store), before);
});

test("undo leaves alone what the user has corrected since, and learns again what they have said of the rest", async (t) => {
	const { store, add } = empty(t);
	add("提交信息写英文", commit);
	add("提交信息用一句话", commit);
	add("部署用 Docker", deploy);
	add("部署用 docker compose", deploy);
	const { id } = (await dream(store, host((groups) => groups.map((group) => ({ merge: group.map(({ id }) => id), kind: "preference", content: `合并：${group[0]!.content}` }))), never))!;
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

test("a Dream that was cut off goes on as the same Dream, without asking about the first batch again", async (t) => {
	const { store, add } = empty(t);
	for (let i = 0; i < 30; i++) for (const rule of ["first", "second"]) add(`topic${i} ${rule}${i}`, [`topic${i}`, `subject${i}`]);
	const before = contents(store);
	let calls = 0;
	const model = host((groups) => {
		if (++calls === 2) throw new Error("socket hang up");
		return groups.map((group) => ({ merge: group.map(({ id }) => id), kind: "preference", content: `${group[0]!.content} and second` }));
	});
	await assert.rejects(dream(store, model, never), /socket hang up/);
	assert.equal(active(store).length, 40, "the first batch, 20 pairs, is settled");
	const held = await dream(store, host(() => [], () => false), never);
	assert.deepEqual([held?.id, held?.finished], [1, false]);

	const result = await dream(store, model, never);
	assert.deepEqual([result?.id, result?.finished, result?.merged], [1, true, 10]);
	assert.deepEqual(active(store).sort(), Array.from({ length: 30 }, (_, i) => `topic${i} first${i} and second`).sort());
	assert.deepEqual(model.asked[2], model.asked[1]);
	assert.equal(new Set([...model.asked[0]!, ...model.asked[2]!].flat()).size, 60);
	store.undoDream(1);
	assert.deepEqual(contents(store), before);
});

test("a Dream killed once all is tidied is still the one to finish, or to undo", async (t) => {
	for (const undo of [false, true]) {
		const { store, add } = empty(t);
		add("用 pnpm");
		add("用 pnpm");
		const { finishDream } = store;
		store.finishDream = () => {
			throw new Error("killed");
		};
		await assert.rejects(dream(store, host(() => []), never), /killed/);
		store.finishDream = finishDream;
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
	add("用 pnpm", [], "fact");
	const before = store.export();
	const { repeated, related } = preview(store);
	assert.deepEqual(repeated.map((group) => group.map(({ id }) => id)), [[a, b]]);
	assert.ok(related.some((group) => group.map(({ id }) => id).join() === [c, d].join()));
	assert.deepEqual(store.export(), before);
});
