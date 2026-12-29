// btnalit/pi-memory-evolution#177: a rule the entry check called none is judged again once the person says it again.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_DREAM_POLICY } from "./dream-policy.ts";
import { runDream } from "./dream.ts";
import { ENTRY_PROMPT } from "./entry.ts";
import { evolve } from "./evolution.ts";
import { MemoryStore, type DurableMemory } from "./memory-store.ts";
import { hostRoutingPolicy } from "./routing-policy.ts";
import { messagesOf, seenOf } from "./seen.ts";

const RULE = "Run the linter before every commit", MESSAGE = `From now on: ${RULE}.`, OTHER = "Run the linter only after every commit";
const model = { provider: "p", id: "m", contextWindow: 128_000, maxTokens: 8192, cost: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 } };
const ctx = { model, modelRegistry: { getAvailable: () => [model] } } as any;
/** What learning made of a message: a claim of its own, the record it names, or nothing. */
type How = "new" | "names it" | "names other" | "nothing";

/** A store whose entry check finds a rule once `isRule`, and what it was shown. */
function setup(t: TestContext) {
	const directory = mkdtempSync(join(tmpdir(), "said-again-")), store = new MemoryStore(directory, { policy: hostRoutingPolicy({ callsPerHour: 1000 }) });
	t.after(() => {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	});
	const check = { isRule: false, asked: 0, shown: [] as string[] };
	const complete = async (_ctx: unknown, prompt: string, input: string) => {
		const question = JSON.parse(input);
		if (prompt !== ENTRY_PROMPT) return { model: "p/m", text: question.records ? '{"patterns":[],"single":[]}' : '{"operations":[]}' };
		check.asked++;
		check.shown = question.candidates.flatMap((c: any) => c.records.map((r: any) => r.message));
		return { model: "p/m", text: JSON.stringify({ candidates: question.candidates.map((c: any) => ({ id: c.id, statement: c.statement, states: c.records.map((r: any) => r.id), part: [],
			says: check.isRule ? c.records.find((r: any) => r.message?.includes("From now on"))?.message ?? null : null, same: null, instance: null, replaces: [] })) }) };
	};
	let n = 0;
	return {
		store, check,
		/** Dreams, and says how often the entry check asked. */
		async dream(): Promise<number> {
			const before = check.asked;
			await runDream(store, ctx, AbortSignal.timeout(20_000), { policy: { ...DEFAULT_DREAM_POLICY, callsPerRun: 0 }, manual: true, complete } as any);
			return check.asked - before;
		},
		say(session: string, daysAgo: number, message: string, how: How, { content = RULE, ...source }: { kind?: "summary"; automated?: true; content?: string } = {}): void {
			const id = `${source.kind ? "compact" : "user"}:${session}:${++n}`;
			store.capture({ id, scope: "/demo", kind: "user", content: message, createdAt: new Date(Date.now() - daysAgo * 86_400_000 + n).toISOString(), ...source });
			const run = store.beginEvolution(id, true)!, old = run.candidates.find((m) => how === "names other" ? m.content.startsWith(OTHER) : m.content === RULE);
			store.finishEvolution(run, how === "nothing" ? [] : [{ kind: "preference", content, ...(how.startsWith("names") && { replaces: old!.id }) }], "p/m");
		},
		record: (): DurableMemory => store.readMemories().find((m) => m.content === RULE && !m.habit)!,
		profile: (): string[] => store.readMemories().filter((m) => m.profile && m.status !== "forgotten").map(({ content }) => content),
	};
}

for (const [words, message, how] of [["the same words", MESSAGE, "new"], ["the same words", MESSAGE, "names it"], ["the same words", MESSAGE, "nothing"],
	["other words", "From now on the linter runs before each commit, no exceptions.", "new"]] as const)
	test(`${words} are judged again when learning makes of them: ${how}`, async (t) => {
		const s = setup(t);
		s.say("first", 9, MESSAGE, "new");
		assert.equal(await s.dream(), 2, "two answers settle it");
		assert.deepEqual([await s.dream(), s.profile()], [0, []], "nothing new was said, so nothing is asked");
		s.check.isRule = true;
		s.say("second", 5, message, how);
		assert.deepEqual([await s.dream(), s.profile()], [2, [RULE]], "again two answers");
		assert.deepEqual(seenOf(s.record()).map(([session]) => session), ["first", "second"]);
	});

test("each time it is said again is one more check at most, also in one session", async (t) => {
	const s = setup(t);
	s.say("first", 9, MESSAGE, "new");
	await s.dream();
	for (const [session, days] of [["second", 6], ["second", 5], ["third", 4]] as const) {
		s.say(session, days, MESSAGE, "nothing");
		assert.deepEqual([await s.dream(), await s.dream()], [2, 0], `${session}, ${days} days ago`);
	}
	for (let i = 0; i < 12; i++) s.say(`more${i}`, 2, MESSAGE, "nothing");
	assert.deepEqual([await s.dream(), await s.dream()], [2, 0]);
	s.say("last", 1, MESSAGE, "nothing");
	assert.deepEqual([await s.dream(), await s.dream(), s.profile()], [2, 0, []]);
});

test("said again after dreaming reworded the record, it is judged on the new message", async (t) => {
	for (const session of ["first", "second"]) {
		const s = setup(t), other = "Runs the linter before every commit";
		s.say("first", 9, `- ${other}`, "new", { kind: "summary", content: other });
		const old = s.store.readMemories()[0]!;
		assert.ok(s.store.applyDream([{ ...old, content: RULE, revision: old.revision + 1 }], new Map([[old.id, old.revision]]), "model", "Dream 0 merge"));
		await s.dream();
		s.check.isRule = true;
		s.say(session, 5, MESSAGE, "new");
		assert.deepEqual([await s.dream(), s.profile()], [2, [RULE]], session);
	}
});

test("said again in place of another rule, each time counts", async (t) => {
	const s = setup(t);
	s.say("first", 9, MESSAGE, "new");
	for (const [session, days] of [["second", 6], ["third", 4]] as const) {
		s.say(session, days + 1, OTHER, "new", { content: `${OTHER}, ${session}` });
		s.say(session, days, MESSAGE, "names other");
	}
	assert.deepEqual(messagesOf(s.record()).map(([id]) => id), ["user:first:1", "user:second:3", "user:third:5"]);
});

test("a message with no words in it says nothing again", async (t) => {
	const s = setup(t);
	s.say("first", 9, MESSAGE, "new");
	const said = messagesOf(s.record());
	t.mock.method(s.store, "sourceContent", () => undefined);
	s.say("second", 5, "「」", "nothing");
	assert.deepEqual(messagesOf(s.record()), said);
});

test("only what the person typed asks again", async (t) => {
	const s = setup(t);
	s.say("first", 9, MESSAGE, "new");
	await s.dream();
	s.check.isRule = true;
	s.say("first", 9, OTHER, "new", { content: OTHER });
	s.say("program", 7, MESSAGE, "names other", { automated: true });
	s.say("program", 6, MESSAGE, "names it", { automated: true });
	s.say("program", 5, MESSAGE, "new", { automated: true });
	s.say("program", 5, MESSAGE, "nothing", { automated: true });
	s.say("summed", 4, MESSAGE, "new", { kind: "summary" });
	s.say("summed", 3, MESSAGE, "names it", { kind: "summary" });
	s.say("other", 2, "What does the linter do before every commit?", "nothing");
	assert.deepEqual([await s.dream(), s.profile()], [0, []]);
	assert.deepEqual(messagesOf(s.record()).map(([id]) => id), ["user:first:1"]);
});

test("what laid the rule down is still shown once a later message only touches on it", async (t) => {
	for (const second of ["first", "second"]) {
		const s = setup(t);
		s.check.isRule = true;
		s.say("first", 9, MESSAGE, "new");
		s.say(second, 5, "the linter, before the commit, as usual", "names it");
		await s.dream();
		assert.ok(s.check.shown.some((message) => message.includes(MESSAGE)) && s.check.shown.some((message) => message.includes("as usual")), JSON.stringify(s.check.shown));
		assert.deepEqual(s.profile(), [RULE]);
	}
});

test("learning is told to name the record a typed message says again", async (t) => {
	const { store, say } = setup(t);
	say("first", 9, MESSAGE, "new");
	const asked = async (id: string, kind: "user" | "summary", content: string) => {
		store.capture({ id, scope: "/demo", kind, content, createdAt: new Date().toISOString() });
		let prompt = "";
		await evolve(store, id, ctx, AbortSignal.timeout(20_000), async (_ctx, system) => {
			prompt = system;
			return { model: "p/m", text: '{"memories":[]}' };
		});
		return prompt.includes("SAID AGAIN");
	};
	assert.equal(await asked("user:second:x", "user", "Remember to run the linter before you commit."), true);
	assert.equal(await asked("user:third:x", "user", "The cat is called Tom."), false, "no record to name");
	assert.equal(await asked("compact:fourth:x", "summary", "- Run the linter before every commit"), false);
});
