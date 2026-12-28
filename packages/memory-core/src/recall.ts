import type { Evidence, Memory, MemoryKind, MemoryStore, Message } from "./store.ts";
import { ends, sayer, subjects } from "./words.ts";

const QUESTION_CHARACTERS = 4_000;
/** A name leads from one memory to another while no more memories than this say it, or this share of them. */
const RARE = 5;
const RARE_SHARE = 0.02;

const DAY = 24 * 60 * 60 * 1000;
/**
 * What a memory still counts for as the time since the user last said it passes: half the way down to `floor` after each
 * `halfLife`. A state is soon overtaken, a preference hardly ever. Age only orders; it takes nothing out of recall.
 */
const AGEING: Record<MemoryKind, { halfLife: number; floor: number }> = {
	state: { halfLife: 3 * DAY, floor: 0.5 },
	fact: { halfLife: 60 * DAY, floor: 0.5 },
	preference: { halfLife: 240 * DAY, floor: 0.7 },
};

export interface Recalled extends Memory {
	/** When the user last said it. */
	saidAt: number;
	/** What of the question it says. */
	matched: string[];
	/** The name it shares with a memory before it, when it was added only to complete that one's answer. */
	via?: string;
}

/**
 * The memories whose topic the user just named, the most relevant first; none when they named none. Sharing other words
 * is not enough: every request shares some with something.
 */
export function recall(store: MemoryStore, question: string, limit = 5, now = Date.now()): Recalled[] {
	const size = store.size();
	question = ends(question, QUESTION_CHARACTERS);
	const says = sayer(question);
	const asked = subjects(question).map((word) => ({ word, all: store.saying(word) })).filter(({ all }) => all.size);

	const found: { id: number; matched: string[]; score: number; saidAt: number }[] = [];
	for (const id of new Set(asked.flatMap(({ all }) => [...all]))) {
		const memory = store.memory(id)!;
		if (![...memory.terms, ...writtenNames(memory)].some(says)) continue;
		const matched = asked.filter(({ all }) => all.has(id));
		// The fewer memories say a word, the more it tells them apart.
		const weight = matched.reduce((sum, { all }) => sum + Math.log(1 + size / all.size), 0);
		const saidAt = store.evidence(id).at(-1)!.at;
		const { halfLife, floor } = AGEING[memory.kind];
		found.push({ id, matched: matched.map(({ word }) => word), saidAt, score: weight * (floor + (1 - floor) * 2 ** (-Math.max(0, now - saidAt) / halfLife)) });
	}
	found.sort((a, b) => b.score - a.score || b.saidAt - a.saidAt || b.id - a.id);
	const recalled = found.slice(0, limit).map(({ id, matched, saidAt }): Recalled => ({ ...store.memory(id)!, saidAt, matched }));
	const missing = asked.filter(({ word }) => !recalled.some(({ matched }) => matched.includes(word)));
	if (recalled.length && recalled.length < limit && missing.length) {
		const linked = link(store, recalled, missing, Math.max(RARE, size * RARE_SHARE));
		if (linked) recalled.push(linked);
	}
	return recalled;
}

/**
 * The memory that completes the answer by way of a name. "Which port does Hermes' database use" finds that Hermes keeps
 * its data in PostgreSQL; the port is in a memory about PostgreSQL that does not say Hermes. It has to say everything
 * the others leave open, and share a name with one of them that few memories say.
 */
function link(store: MemoryStore, recalled: readonly Recalled[], missing: readonly { word: string; all: Set<number> }[], rare: number): Recalled | undefined {
	const complete = [...missing[0]!.all].filter((id) => missing.every(({ all }) => all.has(id)));
	for (const memory of recalled)
		for (const name of namesIn(memory)) {
			const all = store.saying(name);
			const id = all.size <= rare ? complete.find((id) => all.has(id)) : undefined;
			if (id !== undefined) return { ...store.memory(id)!, saidAt: store.evidence(id).at(-1)!.at, matched: missing.map(({ word }) => word), via: name };
		}
	return undefined;
}

/** The names a memory states: those of its terms it says itself, and those written in it. */
const namesIn = (memory: Memory): string[] => [...memory.terms.filter((term) => memory.content.toLowerCase().includes(term.toLowerCase())), ...writtenNames(memory)];

/** Words no sentence writes that way unless they are names, such as NAS, v2.1 or WireGuard. */
const writtenNames = ({ content }: Memory): string[] => (content.match(/[A-Za-z][\w.+-]*\w/gu) ?? []).filter((word) => /.[A-Z\d]/u.test(word));

export interface Explained extends Memory {
	/** Where the user said it, oldest first. */
	evidence: (Message & Evidence)[];
	/** What it took the place of, each explained the same way. */
	replaced: Explained[];
}

/** Where a memory comes from, down to the user's own words. */
export function explain(store: MemoryStore, id: number): Explained | undefined {
	const memory = store.memory(id);
	return memory && { ...memory, evidence: store.evidence(id), replaced: store.replacedBy(id).map((old) => explain(store, old.id)!) };
}
