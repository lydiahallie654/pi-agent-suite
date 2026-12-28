// What a Dream promises, checked itself and not by example. Once it is through, any two memories in use about the same
// thing have been shown to the model together, in the order they now stand; and none has put together what the user took
// apart by an undo and has not said again. Everything that can change what there is happens here at random, also while
// the model thinks.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { dream, MemoryStore, type Memory, type MemoryHost } from "./index.ts";

const usage: Usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const SUBJECTS = ["部署", "提交信息", "端口", "周报"];
const about = (content: string) => SUBJECTS.find((subject) => content.startsWith(subject));

type Shown = { id: number; content: string };

async function life(seed: number): Promise<void> {
	let state = seed * 7919;
	const chance = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
	const pick = <T>(items: readonly T[]): T => items[Math.floor(chance() * items.length)]!;
	const store = new MemoryStore(":memory:");
	/** Pairs shown in one call, by what they say and the one said first in front, for each answer; and those whose answer was used. */
	const shown = new Map<Usage, string[]>();
	const together = new Set<string>();
	/** What the user corrected; and the pairs they took apart, each by the messages it rested on, which go where it goes. */
	const corrected = new Set<number>();
	let apart: [number[], number[]][] = [];
	const happened: string[] = [];
	const inUse = () => store.export().memories.filter(({ retiredAt }) => !retiredAt);
	const restsOn = (id: number) => store.evidence(id).map(({ message }) => message);

	let at = 0;
	const said = (text: string) => {
		const message = store.addMessage({ session: `s${at}`, entry: "e1", at: ++at * 1000, text });
		store.learned([message]);
		return { message, quote: text };
	};
	const add = (content: string) => store.add({ kind: "fact", content, terms: chance() < 0.5 ? [about(content)!] : [], evidence: [said(content)] });
	const undo = (dream: number) => {
		const before = new Map<number, Memory>(store.export().memories.map((memory) => [memory.id, memory]));
		const heir = (id: number): number => (before.get(id)!.replacedBy ? heir(before.get(id)!.replacedBy!) : id);
		store.undoDream(dream, at * 1000);
		happened.push(`undone Dream ${dream}`);
		const back = inUse().filter(({ id }) => before.get(id)!.retiredAt).map(({ id }) => id);
		for (const one of back) for (const other of [...back, heir(one)]) if (one !== other && heir(one) === heir(other) && store.inUse(other)) apart.push([restsOn(one), restsOn(other)]);
		// What the user had said of what is gone is learned again.
		for (let [message] = store.toLearn(1, 1); message; [message] = store.toLearn(1, 1)) {
			store.addEvidence(pick(back), { message: message.id, quote: message.text });
			store.learned([message.id]);
		}
	};
	const change = () => {
		const now = inUse();
		const one = now.length ? pick(now) : undefined;
		const what = chance();
		if (!one || what < 0.35) happened.push(`new ${add(`${pick(SUBJECTS)}用 v${at}`)}`);
		else if (what < 0.45) happened.push(`${one.id} to the letter: ${add(one.content)}`);
		else if (what < 0.65) {
			happened.push(`said again ${one.id}`);
			store.addEvidence(one.id, said(one.content));
			apart = apart.filter((pair) => !restsOn(one.id).some((message) => pair.flat().includes(message)));
		}
		else if (what < 0.75) {
			happened.push(`corrected ${one.id}`);
			corrected.add(one.id);
			store.retire(one.id, add(`${about(one.content)}改成 v${at}`));
		}
		else {
			const { id } = pick([...store.dreams().filter(({ undoneAt }) => !undoneAt), { id: 0 }]);
			try {
				if (id) undo(id);
			} catch (error) {
				assert.match((error as Error).message, /undo Dream \d+ first/u);
			}
		}
	};
	/** What a model may make of the versions of one thing: right, right but in an order that cannot be carried out, or nothing. */
	const tidy = (versions: Shown[]): object[] => {
		const last = versions.at(-1)!;
		const older = versions.slice(0, -1);
		const all = older.map(({ id }) => ({ retire: id, by: last.id }));
		if (!older.length) return [];
		return pick([
			all,
			older.map(({ id }, i) => ({ retire: id, by: versions[i + 1]!.id })).reverse(),
			[{ merge: versions.map(({ id }) => id), kind: "fact", content: `${last.content}，合并` }],
			[all[0]!, { merge: versions.map(({ id }) => id), kind: "fact", content: `${last.content}，合并` }],
			[{ retire: last.id, by: older[0]!.id }],
			[],
		]);
	};
	const host: MemoryHost = {
		models: [{ id: "first" } as Model<Api>],
		allow: () => chance() > 0.05,
		complete: async (_model, _prompt, input) => {
			const { records } = JSON.parse(input) as { records: Shown[] };
			happened.push(`shown ${records.map(({ id }) => id)}`);
			assert.ok(happened.length < 1_000, "asks without end");
			while (chance() < 0.2) change();
			const answer = { ...usage };
			shown.set(answer, records.flatMap(({ content }, i) => records.slice(i + 1).map((later) => `${content} / ${later.content}`)));
			const operations = SUBJECTS.flatMap((subject) => tidy(records.filter(({ content }) => about(content) === subject)));
			happened.push(JSON.stringify(operations));
			return { text: JSON.stringify({ operations }), usage: answer };
		},
	};

	for (let night = 0; night < 12; night++) {
		for (let i = 0; i < 1 + chance() * 4; i++) change();
		for (let tries = 0; ; tries++) {
			assert.ok(tries < 50, "dreams without end");
			const result = await dream(store, host, new AbortController().signal);
			for (const answer of result?.usage ?? []) for (const pair of shown.get(answer)!) together.add(pair);
			if (!result || result.finished) break;
		}
		happened.push("through");
		const now = inUse().map((memory) => ({ ...memory, said: memory.evidence.at(-1)!.message })).sort((a, b) => a.said - b.said || a.id - b.id);
		for (const [i, one] of now.entries())
			// Copies that an undo brought back count as said when the last of them was.
			for (const later of now.slice(i + 1).some(({ content }) => content === one.content) ? [] : now.slice(i + 1))
				if (about(one.content) === about(later.content))
					assert.ok(together.has(`${one.content} / ${later.content}`), `life ${seed}: "${one.content}" (${one.id}) was not shown with "${later.content}" (${later.id}):\n${happened.join("\n")}`);
		const { memories } = store.export();
		const holding = (messages: number[]) => new Set(memories.filter(({ evidence }) => evidence.some(({ message }) => messages.includes(message))).map(({ id }) => id));
		for (const pair of apart) {
			const [first, second] = pair.map(holding) as [Set<number>, Set<number>];
			for (const { id, replacedBy } of memories) {
				const into = corrected.has(id) ? undefined : replacedBy;
				const joined = (first.has(id) && (second.has(id) || second.has(into!))) || (second.has(id) && first.has(into!));
				assert.ok(!joined, `life ${seed}: ${id}, now in ${into ?? id}, is with what the user took apart from it:\n${happened.join("\n")}`);
			}
		}
	}
	store.close();
}

test("once a Dream is through, all that is in use about one thing was shown together, and nothing taken apart is together again", async () => {
	for (let seed = 1; seed <= 60; seed++) await life(seed);
});
