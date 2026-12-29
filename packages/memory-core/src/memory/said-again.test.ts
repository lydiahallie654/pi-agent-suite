// btnalit/pi-memory-evolution#177: a rule the entry check called none is judged again once the person says it again.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { dayBook } from "./data-days.ts";
import { DEFAULT_DREAM_POLICY } from "./dream-policy.ts";
import { runDream } from "./dream.ts";
import { ENTRY_PROMPT, entryInput, hopeless, judgeEntries, MAX_CHECK_SESSIONS, settleEntries, testimony, type Settling } from "./entry.ts";
import { evolve } from "./evolution.ts";
import { MemoryStore, type DurableMemory } from "./memory-store.ts";
import type { Count, Pattern } from "./patterns.ts";
import type { Asked } from "./profile.ts";
import { fingerprint } from "./privacy.ts";
import { hostRoutingPolicy } from "./routing-policy.ts";
import { messagesOf, seenOf, type SaidIn } from "./seen.ts";
import { openDatabase } from "./sqlite.ts";

const RULE = "Run the linter before every commit", MESSAGE = `From now on: ${RULE}.`, OTHER = "Run the linter only after every commit";
const model = { provider: "p", id: "m", contextWindow: 128_000, maxTokens: 8192, cost: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 } };
const ctx = { model, modelRegistry: { getAvailable: () => [model] } } as any;
/** What learning made of a message: a claim of its own, the record it names, or nothing. */
type How = "new" | "names it" | "names other" | "nothing";
interface Source { kind?: "summary"; automated?: true }
interface Claimed { content?: string; claimed?: "preference" | "decision" | "fact" }
const DAY = 86_400_000;

/** A store whose entry check finds a rule once `isRule`, and what it was shown. */
function setup(t: TestContext) {
	const directory = mkdtempSync(join(tmpdir(), "said-again-")), store = new MemoryStore(directory, { policy: hostRoutingPolicy({ callsPerHour: 1000 }) });
	t.after(() => {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	});
	/** `over`: the statement that takes the place of the other one, when both are asked about. `wording`: how the line is put.
	 * `habit`: the one all records are found to say. */
	const check = { isRule: false, asked: 0, shown: [] as string[], over: undefined as string | undefined, wording: undefined as string | undefined, habit: undefined as string | undefined };
	const complete = async (_ctx: unknown, prompt: string, input: string) => {
		const question = JSON.parse(input);
		if (prompt !== ENTRY_PROMPT) return { model: "p/m", text: question.records ? JSON.stringify({ single: [], patterns: check.habit ? [{ statement: check.habit, same: null, cites: question.records.map((r: any) => r.id), assistantSaid: [], replaces: null, category: "process" }] : [] }) : '{"operations":[]}' };
		check.asked++;
		check.shown = question.candidates.flatMap((c: any) => c.records.flatMap((r: any) => r.message ?? []));
		return { model: "p/m", text: JSON.stringify({ candidates: question.candidates.map((c: any) => ({ id: c.id, statement: check.wording ?? c.statement, states: c.records.map((r: any) => r.id), part: [],
			says: check.isRule ? c.records.flatMap((r: any) => r.message?.match(/From now on: [^.]+\./u) ?? [])[0] ?? null : null, same: null, instance: null,
			replaces: [...question.entries, ...question.candidates].filter((o: any) => o.statement !== c.statement && (check.over === "each other" || c.statement === check.over)).map((o: any) => o.id) })) }) };
	};
	let n = 0;
	return {
		store, check, directory,
		/** Dreams, and says how often the entry check asked. */
		async dream(): Promise<number> {
			const before = check.asked;
			await runDream(store, ctx, AbortSignal.timeout(20_000), { policy: { ...DEFAULT_DREAM_POLICY, callsPerRun: 0 }, manual: true, complete } as any);
			return check.asked - before;
		},
		say(session: string, daysAgo: number, message: string, how: How, { content, claimed, ...source }: Source & Claimed = {}): void {
			this.learn(this.capture(session, daysAgo, message, source), how, { content, claimed });
		},
		capture(session: string, daysAgo: number, message: string, source: Source = {}): string {
			const id = `${source.kind ? "compact" : "user"}:${session}:${++n}`;
			store.capture({ id, scope: "/demo", kind: "user", content: message, createdAt: new Date(Date.now() - daysAgo * DAY + n).toISOString(), ...source });
			return id;
		},
		/** False when it is not learned any more: the user turned down a text it holds while it waited. */
		learn(id: string, how: How, { content = RULE, claimed: kind = "preference" }: Claimed = {}): boolean {
			const run = store.beginEvolution(id, true);
			if (!run) return false;
			const old = run.candidates.find((m) => how === "names other" ? m.content.startsWith(OTHER) : m.content === RULE);
			store.finishEvolution(run, how === "nothing" ? [] : [{ kind, content, ...(how.startsWith("names") && old && { replaces: old.id }) }], "p/m");
			return true;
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
		s.say(session, days, `${MESSAGE} This is the ${session} time.`, "names other");
	}
	assert.deepEqual(messagesOf(s.record()).map(([id]) => id), ["user:first:1", "user:second:3", "user:third:5"]);
});

test("which messages said it follows what the user undoes and corrects", (t) => {
	const s = setup(t), said = () => messagesOf(s.record()).map(([id]) => id);
	s.say("first", 9, MESSAGE, "new");
	s.say("second", 8, MESSAGE, "names it");
	const named = s.store.history("/demo")[0]!.id;
	s.say("third", 7, MESSAGE, "nothing");
	s.store.undo(named);
	assert.deepEqual(said(), ["user:first:1", "user:third:3"], "only what is undone goes");
	const other = s.store.act(s.record().id, "correct", OTHER);
	const corrected = () => s.store.readMemories().find((m) => m.content === OTHER)!;
	assert.deepEqual(messagesOf(corrected()), [], "none of them said the corrected text");
	s.say("fourth", 5, OTHER, "new", { content: OTHER });
	assert.deepEqual(messagesOf(corrected()).map(([id]) => id), ["user:fourth:4"]);
	s.store.undo(other);
	assert.deepEqual(said(), ["user:first:1", "user:third:3"], "nor does what said the corrected text say the first");
});

test("a record is said again only by a message the user typed, in its own kind, where it still stands", async (t) => {
	const summary = () => {
		const s = setup(t);
		s.say("summed", 5, `- ${RULE}`, "new", { kind: "summary" });
		return s;
	};
	for (const how of ["new", "nothing"] as const) {
		const s = summary(), before = s.record();
		s.say("program", 3, MESSAGE, how, { automated: true });
		assert.equal(s.record().evidence!.basis, "summary", "a program makes no statement of the user's");
		s.store.act(before.id, "pin");
		const pinned = s.record();
		s.say("mine", 2, MESSAGE, how);
		assert.deepEqual({ ...s.record(), seen: undefined, said: undefined }, { ...pinned, seen: undefined, said: undefined }, "pinned, it is changed by the user only");
	}
	const late = summary(), at = late.record().updatedAt;
	late.say("mine", 9, MESSAGE, "new");
	assert.deepEqual([late.record().evidence!.basis, late.record().updatedAt], ["user_statement", at], "learned late, it does not make the record older");
	const kinds = setup(t);
	kinds.say("first", 9, MESSAGE, "new");
	kinds.say("second", 5, "Is it so that the linter runs before every commit?", "new", { claimed: "fact" });
	assert.equal(messagesOf(kinds.record()).length, 1, "a fact is no rule");
	const both = summary(), old = both.record(), run = both.store.beginEvolution(both.capture("mine", 3, `${CHANGED}, no longer before every commit.`), true)!;
	both.store.finishEvolution(run, [{ kind: "preference", content: CHANGED, replaces: old.id }, { kind: "preference", content: RULE }], "p/m");
	const now = both.store.readMemories().find(({ id }) => id === old.id)!;
	assert.deepEqual([now.status, now.evidence!.basis], ["forgotten", "summary"], "nor one the same message puts another in place of");
	const filed = setup(t);
	filed.capture("summed", 5, `## Constraints & Preferences\n- ${RULE}`, { kind: "summary" });
	filed.say("summed", 4, `- ${RULE}`, "names it", { kind: "summary", claimed: "decision" });
	filed.say("mine", 3, "The linter, before every commit!", "new");
	const live = filed.store.readMemories().filter((m) => m.content === RULE && m.status !== "forgotten");
	assert.deepEqual(live.map((m) => [m.kind, messagesOf(m).map(([id]) => id)]), [["decision", ["user:mine:3"]]], "filed as another kind since, it is that one");
	const habit = setup(t);
	habit.check.habit = RULE;
	for (let i = 1; i <= 8; i++) habit.say(`summed${i}`, 40 - 4 * i, `- Linter run before commit ${i}`, "new", { kind: "summary", content: `Linter run before commit ${i}` });
	await habit.dream();
	assert.deepEqual(habit.profile(), [RULE]);
	habit.say("mine", 3, MESSAGE, "new");
	habit.say("again", 2, VAGUE, "new");
	assert.equal(messagesOf(habit.record()).length, 2, "nor the habit found in the same words, but the record beside it");
});

test("a list of messages that does not read stops recall, as every record that does not", (t) => {
	const s = setup(t), db = openDatabase(join(s.directory, "memory.sqlite"));
	t.after(() => db.close());
	s.say("first", 9, MESSAGE, "new");
	const m = s.record(), store = (said: unknown) => db.prepare("UPDATE memories SET data=? WHERE id=?").run(JSON.stringify({ ...m, said }), m.id);
	for (const said of ["user:first:1", [["user:first:1"]], [["user:first:1", "yesterday"]], [["", m.createdAt]], Array.from({ length: 25 }, (_, i) => [`user:first:${i}`, m.createdAt])]) {
		store(said);
		assert.throws(() => s.record(), /Invalid memory/u, JSON.stringify(said));
	}
	store([["user:first:1", m.createdAt]]);
	assert.ok(s.record());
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
	const first = setup(t);
	first.check.isRule = true;
	first.say("program", 9, MESSAGE, "new", { automated: true });
	assert.equal(await first.dream(), 0, "nor what a program said first");
	first.say("mine", 5, VAGUE, "names it");
	assert.deepEqual([await first.dream(), first.check.shown, first.profile()], [2, [VAGUE], []]);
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
	const s = setup(t), { store } = s;
	s.say("first", 9, MESSAGE, "new");
	const asked = async (id: string, kind: "user" | "summary", content: string, automated?: true) => {
		store.capture({ id, scope: "/demo", kind, content, createdAt: new Date().toISOString(), ...(automated && { automated }) });
		let prompt = "";
		await evolve(store, id, ctx, AbortSignal.timeout(20_000), async (_ctx, system) => {
			prompt = system;
			return { model: "p/m", text: '{"memories":[]}' };
		});
		return prompt.includes("SAID AGAIN");
	};
	assert.equal(await asked("user:second:x", "user", "Remember to run the linter before you commit."), true);
	assert.equal(await asked("user:program:x", "user", "Remember to run the linter before you commit.", true), false);
	assert.equal(await asked("user:third:x", "user", "The cat is called Tom."), false, "no record to name");
	assert.equal(await asked("compact:fourth:x", "summary", "- Run the linter before every commit"), false);
});

const VAGUE = "the linter, before the commit, as usual", CHANGED = "Run the linter only after every push";

test("what the user says is not theirs neither asks again nor speaks for them", async (t) => {
	for (const seen of [true, false]) {
		const s = setup(t);
		s.say("brief", 9, MESSAGE, "new");
		if (seen) await s.dream();
		s.store.notMine([s.record().id]);
		s.check.isRule = true;
		s.say("mine", 5, VAGUE, "names it");
		await s.dream();
		assert.deepEqual([s.check.shown.filter((message) => message.includes("From now on")), s.profile()], [[], []], "the brief is not shown as theirs");
		s.say("mine", 4, MESSAGE, "new");
		assert.deepEqual([await s.dream(), s.profile()], [2, [RULE]], "their own is");
	}
	const brief = setup(t);
	brief.say("brief", 9, MESSAGE, "new");
	brief.store.notMine([brief.record().id]);
	brief.store.disownSessions(["brief"]);
	brief.say("brief", 5, MESSAGE, "new");
	assert.equal(brief.record().evidence!.basis, "summary", "a session that is not theirs makes no statement of theirs");
	const s = setup(t);
	s.say("mine", 9, MESSAGE, "new");
	await s.dream();
	s.check.isRule = true;
	for (const learnt of ["before", "after"] as const) for (const how of ["new", "names it", "nothing"] as const) {
		const session = `${learnt} ${how}`, id = s.capture(session, 7, MESSAGE);
		if (learnt === "before") s.learn(id, how);
		s.store.disownSessions([session]);
		if (learnt === "after") s.learn(id, how);
		assert.deepEqual([await s.dream(), s.profile()], [0, []], session);
	}
});

test("a rule said clearly right after one that is not theirs is judged, with no dreaming between", async (t) => {
	const s = setup(t);
	s.say("brief", 9, `Brief for the agent: ${RULE}`, "new");
	await s.dream();
	s.store.notMine([s.record().id]);
	s.check.isRule = true;
	s.say("mine", 5, MESSAGE, "new");
	assert.deepEqual([await s.dream(), s.profile()], [2, [RULE]]);
});

test("of two rules the one the user said last stands, whatever a program repeats since", async (t) => {
	for (const program of [undefined, "names it", "new", "nothing"] as const) for (const known of [true, false]) {
		const s = setup(t);
		Object.assign(s.check, { isRule: true, over: "each other" });
		s.say("first", 9, MESSAGE, "new");
		s.say("second", 5, `From now on: ${CHANGED}.`, "new", { content: CHANGED });
		if (program) s.say("program", 3, MESSAGE, program, known ? { automated: true } : {});
		if (!known) s.store.disownSessions(["program"]);
		await s.dream();
		assert.deepEqual(s.profile(), [CHANGED], `${program}, ${known}`);
		s.say("third", 1, MESSAGE, "names it");
		await s.dream();
		assert.deepEqual(s.profile(), [RULE], `${program}, ${known}: said again by the user`);
		s.say("fourth", 0.9, `From now on: ${CHANGED}.`, "new", { content: CHANGED });
		await s.dream();
		assert.deepEqual(s.profile(), [CHANGED], "back to one that had been replaced");
		s.say("fourth", 0.8, MESSAGE, "new");
		s.say("fourth", 0.7, `From now on: ${CHANGED}.`, "new", { content: CHANGED });
		await s.dream();
		assert.deepEqual(s.profile(), [CHANGED], "there and back between two dreams");
	}
});

test("which was said last settles it only between two rules the user laid down", async (t) => {
	for (const first of ["theirs", "the habit"] as const) {
		const s = setup(t), habit = first === "theirs" ? RULE : CHANGED, own = habit === RULE ? CHANGED : RULE;
		Object.assign(s.check, { isRule: true, over: "each other", habit });
		// The one that is in was said later than the other.
		const steps = [() => s.say("mine", first === "theirs" ? 5 : 12, `From now on: ${own}.`, "new", { content: own }),
			() => { for (let i = 1; i <= 8; i++) s.say(`summed${i}`, 40 - 4 * i, `- ${habit} ${i}`, "new", { kind: "summary", content: `${habit} ${i}` }); }];
		for (const step of first === "theirs" ? steps : steps.reverse()) {
			step();
			await s.dream();
		}
		assert.deepEqual(s.profile().sort(), [CHANGED, RULE].sort(), `${first} first`);
	}
});

test("a rule another one took the place of is not asked about again until it is said again", async (t) => {
	const s = setup(t);
	Object.assign(s.check, { isRule: true, over: CHANGED });
	s.say("first", 9, MESSAGE, "new");
	s.say("again", 8, MESSAGE, "new");
	s.say("second", 5, `From now on: ${CHANGED}.`, "new", { content: CHANGED });
	await s.dream();
	assert.deepEqual([await s.dream(), s.profile()], [0, [CHANGED]]);
});

test("a message learned late, or filed as another kind, counts all the same", async (t) => {
	for (const how of ["new", "names it", "nothing"] as const) {
		const s = setup(t), late = s.capture("first", 9, MESSAGE);
		s.say("second", 5, how === "nothing" ? MESSAGE : VAGUE, "new");
		await s.dream();
		s.check.isRule = true;
		s.learn(late, how);
		assert.deepEqual([await s.dream(), s.profile(), seenOf(s.record()).map(([session]) => session)], [2, [RULE], ["first", "second"]], how);
		assert.deepEqual(messagesOf(s.record()).map(([id]) => id), ["user:first:1", "user:second:2"], "in the order they were said");
	}
	for (const how of ["new", "names it"] as const) {
		const s = setup(t);
		s.say("first", 9, MESSAGE, "new");
		await s.dream();
		s.check.isRule = true;
		s.say("second", 5, MESSAGE, how, { claimed: "decision" });
		assert.deepEqual([await s.dream(), s.profile(), seenOf(s.record()).length], [2, [RULE], 2], how);
	}
});

test("a rule said again after many other things counts too", async (t) => {
	const s = setup(t);
	s.say("first", 9, "以后每次提交之前都要先跑一遍检查工具", "new");
	await s.dream();
	for (let i = 0; i < 40; i++) s.say(`other${i}`, 7, `city${i} is served by line${i}`, "new", { content: `city${i} is served by line${i}`, claimed: "fact" });
	s.say("second", 5, "以后每次提交之前都要先跑一遍检查工具", "new");
	assert.equal(await s.dream(), 2);
});

test("however often it is said, the first time is still shown", async (t) => {
	const s = setup(t);
	for (let i = 0; i < 30; i++) s.say(`s${i}`, 40 - i, i ? `${VAGUE} ${i}` : MESSAGE, "new");
	s.check.isRule = true;
	await s.dream();
	assert.deepEqual(s.profile(), [RULE]);
});

test("said again after it was turned down, in the same session, only the new words are shown, each time", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const other = "Always run the linter before every commit";
	// Put in the record's very words, that text is turned down as well; put in others, only the line is.
	for (const [line, way] of [[RULE, "undo"], [other, "undo"], [other, "forget"]] as const) {
		const s = setup(t);
		Object.assign(s.check, { isRule: true, wording: line });
		s.say("one", 0, MESSAGE, "new");
		await s.dream();
		assert.deepEqual(s.profile(), [line]);
		for (const time of ["once", "twice"]) {
			t.mock.timers.tick(DAY);
			const entry = s.store.readMemories().find((m) => m.profile && m.status !== "forgotten")!;
			// Forgotten, a wording is not used again: the line is then put in the record's, and forgetting that forgets the record.
			if (way === "forget" && time === "once") s.store.act(entry.id, "forget"); else s.store.undo(s.store.history("/demo")[0]!.id);
			assert.deepEqual([s.profile(), s.store.textsTurnedDown().get(fingerprint(entry.content))], [[], Date.now()]);
			t.mock.timers.tick(DAY);
			s.say("one", 0, `${VAGUE}, ${time}`, "names it");
			await s.dream();
			assert.deepEqual([s.check.shown, s.profile()], [[`${VAGUE}, ${time}`], []], `${line}, ${way}`);
			t.mock.timers.tick(DAY);
			s.say("one", 0, `${MESSAGE} ${time}`, "new");
			await s.dream();
			assert.deepEqual([s.check.shown, s.profile().length], [[`${VAGUE}, ${time}\n${MESSAGE} ${time}`], 1], `${line}, ${way}`);
		}
	}
});

test("a corrected record's line, turned down, comes back once the user types it again", async (t) => {
	const s = setup(t);
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	Object.assign(s.check, { isRule: true, wording: "Always run the linter before every commit" });
	s.say("first", 0, OTHER, "new", { content: OTHER });
	s.store.act(s.store.readMemories()[0]!.id, "correct", RULE);
	t.mock.timers.tick(DAY);
	s.say("second", 0, MESSAGE, "new");
	await s.dream();
	const [line] = s.store.readMemories().filter((m) => m.profile);
	assert.ok(line);
	t.mock.timers.tick(DAY);
	s.store.act(line.id, "forget");
	t.mock.timers.tick(DAY);
	assert.deepEqual([await s.dream(), s.profile()], [0, []]);
	s.say("second", 0, MESSAGE, "new");
	await s.dream();
	assert.equal(s.profile().length, 1);
});

const on = (day: number) => `2026-05-${String(day).padStart(2, "0")}T10:00:00.000Z`;
/** What the check is shown of a record, by session: the sessions it was said in, the messages the user typed, and when its text was turned down. */
function shownOf(record: Partial<DurableMemory>, sessions: string[], turnedDown?: number) {
	const said = record.said ?? [], m = { id: "m", kind: "preference", content: RULE, scope: "/demo", sourceEntryId: said[0]?.[0] ?? "compact:s:1", createdAt: on(1), updatedAt: on(1), revision: 1, layer: "durable",
		status: "provisional", evidence: { basis: "user_statement", method: "model", sourceId: said[0]?.[0] ?? "compact:s:1", at: on(1) }, ...record } as DurableMemory;
	const { rows } = testimony(RULE, new Map(sessions.map((session) => [session, on(1).slice(0, 10)])), [m], new Map([[m.id, m]]), {
		originals: () => sessions.map((session) => ({ session, day: on(1).slice(0, 10), record: m })), tookPlaceOf: () => [], source: () => undefined, quote: (id) => `message ${id}`,
		turnedDown: () => turnedDown === undefined ? undefined : Date.parse(on(turnedDown)) });
	return rows.map(({ session, message, own }) => [session, message, own]);
}
test("the check is shown the user's own messages of each session, and what it has read is known by them", () => {
	const said: SaidIn[] = [["user:a:1", on(1)], ["user:a:2", on(5)], ["user:b:3", on(6)]];
	assert.deepEqual(shownOf({ said }, ["a", "b", "program"]), [["a", "message user:a:1\nmessage user:a:2", ["m", "user:a:2"]], ["b", "message user:b:3", ["user:b:3"]], ["program", undefined, undefined]]);
	assert.deepEqual(shownOf({ said }, ["a", "b", "program"], 4), [["a", "message user:a:2", ["user:a:2"]], ["b", "message user:b:3", ["user:b:3"]]], "turned down on the 4th");
	assert.deepEqual(shownOf({ said }, ["a", "b", "program"], 7), []);
});

test("what there is no room to show stays to be read, and what is new is shown first", () => {
	const sessions = Array.from({ length: MAX_CHECK_SESSIONS + 5 }, (_, i) => `s${i}`), id = (session: string) => `user:${session}:1`, again = "user:s7:2";
	const rows = sessions.map((session) => ({ session, day: "2026-05-01", text: RULE, message: MESSAGE, own: session === "s7" ? [id(session), again] : [id(session)] }));
	const ask = (check?: Pattern["check"]) => {
		const pattern: Pattern = { key: "k", owner: "local", statement: RULE, cites: ["m"], ...(check && { check }) };
		const count = { applies: "global", said: new Map(sessions.map((session) => [session, "2026-05-01"])), basis: ["m"], heard: rows.flatMap(({ own }) => own) } as unknown as Count;
		const asked = { pattern, id: "habit:k", said: false, fixed: false, claims: [], count } as Asked, call = entryInput([{ asked, evidence: { rows, silent: [] } }], []);
		const shown = [...call.candidates.get("c1")!.rows].map(([label, row]) => ({ label, row }));
		const settle = () => settleEntries(call, judgeEntries(JSON.stringify({ candidates: [{ id: "c1", statement: RULE, states: shown.map(({ label }) => label), part: [], says: null, same: null, instance: null, replaces: [] }] }), call),
			{ byId: new Map(), notOwn: new Set(), book: dayBook([], new Set()), state: { version: 1, read: {}, patterns: [pattern] }, replaced: new Map(), confirmed: new Set(), lasting: new Set(), aside: () => {}, refused: () => {} } as unknown as Settling);
		return { asked, pattern, shown: shown.map(({ row }) => row.session), settle };
	};
	const first = ask();
	assert.equal(first.shown.length, MAX_CHECK_SESSIONS);
	assert.ok(!first.shown.includes("s7"), "there is no room for it");
	first.settle();
	assert.deepEqual(first.pattern.check!.heard!.map((heard) => heard.split(":")[1]).sort(), [...first.shown].sort());
	assert.ok(ask({ yes: sessions, heard: rows.flatMap(({ own }) => own).filter((heard) => heard !== again) }).shown.includes("s7"), "said again there since");
	assert.equal(hopeless(first.asked, { rows: [], silent: [] }, () => {}), true);
	assert.deepEqual(new Set(first.pattern.check!.heard), new Set(first.asked.count.heard), "nothing of it can be shown, so none of it is asked about again");
});

/** Whatever happens in whatever order: (1) dreaming asks when the user said it again, and only then, once; (2) only words of theirs, not
 * taken back, are shown as theirs; (3) every session they said it in counts; (4) once the check sees right, it is a rule just when
 * one of their words that still count lays it down. */
test("in any order, what counts is what the user said and has not taken back", async (t) => {
	const STEPS = ["own", "own", "late", "program", "summary", "brief", "disown", "not mine", "undo", "forget", "other", "dream", "dream"] as const;
	for (let seed = 1; seed <= 60; seed++) {
		let state = seed * 7919;
		const random = (n: number) => (state = (state * 48271) % 2147483647) % n, pick = <T>(all: readonly T[]): T => all[random(all.length)]!;
		t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T09:00:00Z") });
		const s = setup(t), log: string[] = [], late: { id: string; words: string; session: string; at: number }[] = [];
		const disowned = new Set<string>();
		let own: { words: string; session: string; read?: true }[] = [], tookBackAt = 0, n = 0;
		const live = () => s.record().evidence?.basis === "user_statement" && s.record().status !== "forgotten";
		const heard = (words: string, session: string) => { if (!disowned.has(session)) own.push({ words, session }); };
		const dream = async () => {
			const fresh = own.some(({ read }) => !read), asks = await s.dream(), at = `seed ${seed}: ${log.join(" > ")}`;
			assert.equal(asks > 0, fresh, `asked ${asks} times, ${at}`);
			assert.equal(await s.dream(), 0, `asked twice for one, ${at}`);
			const shown = s.check.shown.flatMap((message) => message.split("\n"));
			if (asks) assert.deepEqual([shown.filter((line) => !own.some(({ words }) => words === line)), own.filter(({ words, read }) => !read && !shown.includes(words))], [[], []], `not theirs, or not shown, ${at}`);
			for (const { session } of own) assert.ok(seenOf(s.record()).some(([known]) => known === session), `${session} does not count, ${at}`);
			own.forEach((message) => message.read = true);
		};
		s.say("s0", 0, `${pick([MESSAGE, VAGUE])} #0`, "new");
		heard((s.store.sourceContent(messagesOf(s.record())[0]![0])!).content, "s0");
		for (let i = 1; i <= 12; i++) {
			const step = pick(STEPS), session = `s${random(4)}`, how = pick(["new", "names it"] as const), claimed = pick(["preference", "preference", "decision"] as const);
			t.mock.timers.tick(DAY * (1 + random(3)));
			let words = `${pick([MESSAGE, VAGUE, VAGUE])} #${++n}`;
			log.push(`${step} ${session} ${how} ${claimed} ${words}`);
			if (step === "own") {
				const same = random(3) === 0 && own.length > 0;
				if (same) words = pick(own).words;
				s.say(session, 0, words, same ? "nothing" : how, { claimed });
				heard(words, session);
			} else if (step === "late") {
				const at = Date.now(), waiting = late.pop();
				if (!waiting) late.push({ id: s.capture(session, 0, words), words, session, at });
				else if (waiting.at > tookBackAt && s.learn(waiting.id, how, { claimed })) heard(waiting.words, waiting.session);
			} else if (step === "program") s.say(`program${i}`, 0, words, how, { automated: true });
			else if (step === "summary") s.say(session, 0, `- ${words}`, how, { kind: "summary" });
			else if (step === "brief") {
				s.say(`brief${i}`, 0, words, how);
				s.store.disownSessions([`brief${i}`]);
			} else if (step === "disown") {
				if (!own.some((o) => o.session === session)) continue;
				s.store.disownSessions([session]);
				disowned.add(session);
				own = own.filter((o) => o.session !== session);
			} else if (step === "not mine") {
				if (!live()) continue;
				s.store.notMine([s.record().id]);
				own = [];
			} else if (step === "undo") {
				s.say(session, 0, words, how);
				// Where the record only heard it again, nothing was changed that could be undone.
				const [event] = s.store.history("/demo");
				if (event!.after.length) s.store.undo(event!.id); else heard(words, session);
			} else if (step === "forget") {
				if (live()) s.store.undo(s.store.act(s.record().id, "forget"));
			} else if (step === "other") s.say(session, 0, `Fact ${i}: city${i} is served by line${i}`, "new", { content: `city${i} is served by line${i}`, claimed: "fact" });
			else await dream();
			if (!own.length) tookBackAt = Date.now();
		}
		await dream();
		s.check.isRule = true;
		t.mock.timers.tick(DAY);
		s.say("last", 0, VAGUE, "names it");
		heard(VAGUE, "last");
		await dream();
		// A record forgotten and put back stays out of the profile: undoing a forget leaves its text blocked (`undoChange`).
		if (!log.some((step) => step.startsWith("forget"))) assert.deepEqual(s.profile(), own.some(({ words }) => words.includes("From now on")) ? [RULE] : [], `seed ${seed}: ${log.join(" > ")}`);
		t.mock.timers.reset();
	}
});

test("in any order, a line the user turned down comes back only on what they typed since", async (t) => {
	const STEPS = ["own", "own", "late", "program", "summary", "drop", "drop", "dream", "dream"] as const;
	for (let seed = 1; seed <= 60; seed++) {
		let state = seed * 7919;
		const random = (n: number) => (state = (state * 48271) % 2147483647) % n, pick = <T>(all: readonly T[]): T => all[random(all.length)]!;
		t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T09:00:00Z") });
		const s = setup(t), log: string[] = [], late: { id: string; words: string; at: number }[] = [];
		let own: string[] = [], droppedAt = 0;
		// Put in the record's very words, that text is turned down as well; put in others, only the line is.
		const line = pick([RULE, "Always run the linter before every commit"]);
		Object.assign(s.check, { isRule: true, wording: line });
		const dream = async () => {
			const asked = await s.dream(), at = `seed ${seed}, ${line}: ${log.join(" > ")}`;
			if (asked) assert.deepEqual(s.check.shown.flatMap((message) => message.split("\n")).filter((words) => !own.includes(words)), [], `not theirs, or from before, ${at}`);
			// A wording they forgot is not used again: the line is then put in the record's.
			assert.equal(s.profile().length, own.some((words) => words.includes("From now on")) ? 1 : 0, at);
		};
		s.say("s0", 0, `${MESSAGE} #0`, "new");
		own.push(`${MESSAGE} #0`);
		for (let i = 1; i <= 12; i++) {
			const step = pick(STEPS), session = `s${random(3)}`, how = pick(["new", "names it"] as const), words = `${pick([MESSAGE, VAGUE, VAGUE])} #${i}`;
			t.mock.timers.tick(DAY * (1 + random(3)));
			log.push(`${step} ${session} ${how} ${words}`);
			if (step === "own") {
				s.say(session, 0, words, how);
				own.push(words);
			} else if (step === "late") {
				const waiting = late.pop();
				if (!waiting) late.push({ id: s.capture(session, 0, words), words, at: Date.now() });
				else if (s.learn(waiting.id, how) && waiting.at > droppedAt) own.push(waiting.words);
			} else if (step === "program") s.say(`program${i}`, 0, words, how, { automated: true });
			else if (step === "summary") s.say(session, 0, `- ${words}`, how, { kind: "summary" });
			else if (step === "drop") {
				const entry = s.store.readMemories().find((m) => m.profile && m.status !== "forgotten"), joined = entry && s.store.history("/demo").find(({ reason }) => reason.includes("added=1"));
				// Forgetting one in the record's very words forgets that record with it, for good.
				if (entry && line !== RULE && random(2)) s.store.act(entry.id, "forget"); else if (joined) s.store.undo(joined.id); else continue;
				own = [];
				droppedAt = Date.now();
			} else await dream();
		}
		await dream();
		t.mock.timers.reset();
	}
});

test("in any order, of two rules that rule each other out the one the user said last stands", async (t) => {
	const STEPS = ["own", "own", "program", "program", "summary", "disown", "dream"] as const, rules = [RULE, CHANGED];
	for (let seed = 1; seed <= 60; seed++) {
		let state = seed * 7919;
		const random = (n: number) => (state = (state * 48271) % 2147483647) % n, pick = <T>(all: readonly T[]): T => all[random(all.length)]!;
		t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T09:00:00Z") });
		const s = setup(t), log: string[] = [];
		Object.assign(s.check, { isRule: true, over: "each other" });
		const dream = async () => {
			await s.dream();
			assert.equal(await s.dream(), 0, `asked again with nothing said, seed ${seed}: ${log.join(" > ")}`);
		};
		let last = pick(rules);
		s.say("s0", 0, `From now on: ${last}.`, "new", { content: last });
		for (let i = 1; i <= 10; i++) {
			const step = pick(STEPS), rule = pick(rules), message = `From now on: ${rule}.`;
			t.mock.timers.tick(DAY * (1 + random(3)));
			log.push(`${step} ${rule}`);
			if (step === "own") {
				s.say(`s${random(3)}`, 0, message, "new", { content: rule });
				last = rule;
			} else if (step === "program") s.say(`program${i}`, 0, message, "new", { content: rule, automated: true });
			else if (step === "summary") s.say(`s${random(3)}`, 0, `- ${message}`, "new", { content: rule, kind: "summary" });
			else if (step === "disown") {
				s.say(`brief${i}`, 0, message, "new", { content: rule });
				s.store.disownSessions([`brief${i}`]);
			} else await dream();
		}
		await dream();
		assert.deepEqual(s.profile(), [last], `seed ${seed}: ${log.join(" > ")}`);
		t.mock.timers.reset();
	}
});
