// What a Dream promises, checked itself and not by example, from nothing but what the user said and undid, and when.
// Once a Dream is through:
// - any two memories in use about the same thing were shown to the model together, in the order they now stand;
// - none has put together what the user took apart by an undo, unless one of them was said again since;
// - and with a model that is always right, nothing else is left beside what was said last.
// Everything that can change what there is happens here at random, also while the model thinks. A life ends early when
// there is more in use than one memory is shown with.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { dream, MemoryStore, type Memory, type MemoryHost } from "./index.ts";

const usage: Usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const SUBJECTS = ["部署", "提交信息"];
/** One memory and the 19 most like it. */
const MOST = 20;
const VALUES = ["甲", "乙", "丙"];
const about = (content: string) => SUBJECTS.find((subject) => content.startsWith(subject));
const value = (content: string) => VALUES.find((one) => content.includes(one));

type Shown = { id: number; content: string };

/**
 * What the model makes of the versions of one thing: anything, or always what is right. Then it retires all that the last
 * one overtook at once, or first merges what says the same as the last one, and leaves the others for its next turn.
 */
type Mind = "any" | "retires" | "merges first";

async function life(seed: number, mind: Mind): Promise<void> {
	let state = seed;
	/** mulberry32: each seed a sequence of its own. */
	const chance = () => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
	};
	const pick = <T>(items: readonly T[]): T => items[Math.floor(chance() * items.length)]!;
	const store = new MemoryStore(":memory:");
	/** Pairs shown in one call, by what they say and the one said first in front, for each answer; and those whose answer was used. */
	const shown = new Map<Usage, string[]>();
	const together = new Set<string>();
	/** What the user corrected; and the pairs they took apart, and when, each by all the messages that had gone into it. */
	const corrected = new Set<number>();
	const apart: { one: number[]; other: number[]; at: number }[] = [];
	const happened: string[] = [];
	const inUse = () => store.export().memories.filter(({ retiredAt }) => !retiredAt);
	const wentInto = (id: number): number[] => [...store.evidence(id).map(({ message }) => message), ...store.replacedBy(id).flatMap((old) => (corrected.has(old.id) ? [] : wentInto(old.id)))];

	let at = 0;
	/** What the user said just now or, learned only later, up to eight things ago. */
	const said = (text: string) => {
		const ago = chance() < 0.1 ? Math.floor(chance() * 8) : 0;
		const message = store.addMessage({ session: `s${at}`, entry: "e1", at: Math.max(1, ++at - ago) * 1000, text });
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
		for (const one of back) for (const other of [...back, heir(one)]) if (one !== other && heir(one) === heir(other) && store.inUse(other)) apart.push({ one: wentInto(one), other: wentInto(other), at: at * 1000 });
		// What the user had said of what is gone is learned again.
		for (let [message] = store.toLearn(1, 1); message; [message] = store.toLearn(1, 1)) {
			store.addEvidence(pick(back), { message: message.id, quote: message.text });
			store.learned([message.id]);
			for (const pair of apart) for (const side of ["one", "other"] as const) pair[side] = pair[side].filter((id) => id !== message!.id);
		}
	};
	const change = () => {
		const now = inUse();
		const one = now.length ? pick(now) : undefined;
		const what = chance();
		if (!one || what < 0.35) happened.push(`new ${add(`${pick(SUBJECTS)}用${pick(VALUES)}，${at}`)}`);
		else if (what < 0.45) happened.push(`${one.id} to the letter: ${add(one.content)}`);
		else if (what < 0.65) happened.push(`said again ${one.id}`), store.addEvidence(one.id, said(one.content));
		else if (what < 0.75) {
			happened.push(`corrected ${one.id}`);
			corrected.add(one.id);
			store.retire(one.id, add(`${about(one.content)}改成${pick(VALUES)}，${at}`));
		}
		else {
			// One Dream or several, in any order.
			do {
				const { id } = pick([...store.dreams().filter(({ undoneAt }) => !undoneAt), { id: 0 }]);
				try {
					if (id) undo(id);
				} catch (error) {
					assert.match((error as Error).message, /undo Dream \d+ first/u);
				}
			} while (chance() < 0.5);
		}
	};
	const tidy = (versions: Shown[], apart: number[][]): object[] => {
		if (versions.length < 2) return [];
		const last = versions.at(-1)!;
		const older = versions.slice(0, -1);
		const all = older.map(({ id }) => ({ retire: id, by: last.id }));
		const merge = { merge: versions.map(({ id }) => id), kind: "fact", content: `${last.content}，合并` };
		if (mind !== "any") {
			const beside = (one: number, other: number) => apart.some((pair) => pair.includes(one) && pair.includes(other));
			const same = versions.toReversed().filter(({ content }) => value(content) === value(last.content)).reduce<number[]>((ids, { id }) => (ids.some((one) => beside(one, id)) ? ids : [...ids, id]), []);
			return mind === "merges first" && same.length > 1 ? [{ ...merge, merge: same }] : all.filter(({ retire }) => !beside(retire, last.id));
		}
		// Right, right but in an order that cannot be carried out, wrong, or nothing.
		return pick([all, older.map(({ id }, i) => ({ retire: id, by: versions[i + 1]!.id })).reverse(), [merge], [all[0]!, merge], [{ retire: last.id, by: older[0]!.id }], []]);
	};
	let crowded = false;
	const host: MemoryHost = {
		models: [{ id: "first" } as Model<Api>],
		allow: () => chance() > 0.05,
		complete: async (_model, _prompt, input) => {
			const { records, apart } = JSON.parse(input) as { records: Shown[]; apart: number[][] };
			happened.push(`shown ${records.map(({ id }) => id)}`);
			assert.ok(happened.length < 1_000, "asks without end");
			crowded ||= inUse().length > MOST;
			while (chance() < 0.4) change();
			const answer = { ...usage };
			shown.set(answer, records.flatMap(({ content }, i) => records.slice(i + 1).map((later) => `${content} / ${later.content}`)));
			const operations = SUBJECTS.flatMap((subject) => tidy(records.filter(({ content }) => about(content) === subject), apart));
			happened.push(JSON.stringify(operations));
			return { text: JSON.stringify({ operations }), usage: answer };
		},
	};

	for (let night = 0; night < 12; night++) {
		for (let i = 0; i < 1 + chance() * 4; i++) change();
		for (let tries = 0; ; tries++) {
			assert.ok(tries < 50, "dreams without end");
			const result = await dream(store, host, new AbortController().signal);
			if (crowded) return store.close();
			for (const answer of result?.usage ?? []) for (const pair of shown.get(answer)!) together.add(pair);
			if (!result || result.finished) break;
		}
		happened.push("through");
		const lived = `life ${seed}, the model ${mind}:\n${happened.join("\n")}\n`;
		const memories = store.export().memories.map((memory) => ({ ...memory, said: store.evidence(memory.id).at(-1)!.at, rests: new Set(memory.evidence.map(({ message }) => message)) }));
		type One = (typeof memories)[number];
		const now = memories.filter(({ retiredAt }) => !retiredAt).sort((a, b) => a.said - b.said || a.id - b.id);
		for (const [i, one] of now.entries())
			// Copies that an undo brought back count as said when the last of them was.
			for (const later of now.slice(i + 1).some(({ content }) => content === one.content) ? [] : now.slice(i + 1))
				if (about(one.content) === about(later.content)) assert.ok(together.has(`${one.content} / ${later.content}`), `${lived}${one.id} was not shown with ${later.id}`);

		const holds = (memory: One, messages: number[]) => messages.some((message) => memory.rests.has(message));
		/** Whether the user took these two apart and has said neither since. */
		const parted = (a: One, b: One) => apart.some(({ one, other, at }) => Math.max(a.said, b.said) <= at && ((holds(a, one) && holds(b, other)) || (holds(a, other) && holds(b, one))));
		for (const memory of memories) {
			const into = corrected.has(memory.id) ? undefined : memories.find(({ id }) => id === memory.replacedBy);
			assert.ok(!parted(memory, memory) && !(into && parted(memory, into)), `${lived}${memory.id}, now ${into?.id}, is with what was taken apart from it`);
		}
		if (mind !== "any")
			for (const [i, one] of now.entries()) {
				const last = now.slice(i + 1).findLast(({ content }) => about(content) === about(one.content));
				assert.ok(!last || parted(one, last), `${lived}${one.id} is left beside ${last?.id}`);
			}
	}
	store.close();
}

for (const mind of ["any", "retires", "merges first"] as const)
	test(`what a Dream promises holds whatever comes in between, when the model ${mind === "any" ? "may say anything" : `is right and ${mind}`}`, async () => {
		for (let seed = 1; seed <= 15; seed++) await life(seed, mind);
	});
