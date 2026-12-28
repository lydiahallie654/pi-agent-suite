import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPlan, checkTitle, gate, nextTasks } from "./loop.mjs";

const plan = (change = {}) => ({
	externalReviewer: "outside",
	phase: 1,
	exits: [
		{ id: "A1", phase: 1, what: "" },
		{ id: "A2", phase: 2, what: "" },
	],
	tasks: [
		{ id: "P1-1", phase: 1, exits: ["A1"], done: true },
		{ id: "P1-2", phase: 1, exits: ["A1"], needs: ["P1-1"] },
		{ id: "P1-3", phase: 1, exits: ["A1"], needs: ["P1-2"] },
		{ id: "P1-4", phase: 1, exits: ["A1"], owner: "Victor" },
	],
	...change,
});
const errors = (change) => checkPlan(plan(change), (path) => path === "real.test.ts").join("\n");

test("check accepts a consistent plan; later phases need no tasks yet", () => {
	assert.equal(errors(), "");
});

test("check catches promises nobody keeps", () => {
	assert.match(errors({ phase: 2 }), /A1: phase 1 is over/);
	assert.match(errors({ phase: 2 }), /A2: no task brings it about/);
	assert.match(errors({ tasks: [{ id: "P1-1", phase: 1, exits: ["A1"], done: true }] }), /A1: every task is done but it is not met/);
	assert.match(errors({ exits: [{ id: "A1", phase: 1, met: ["gone.test.ts"] }] }), /evidence gone.test.ts does not exist/);
	assert.match(errors({ exits: [{ id: "A1", phase: 1, met: [] }] }), /met without evidence/);
	assert.equal(errors({ exits: [{ id: "A1", phase: 1, met: ["real.test.ts"] }] }), "");
});

test("check keeps the external review seat", () => {
	assert.match(errors({ externalReviewer: undefined }), /externalReviewer is missing/);
});

test("check catches broken references", () => {
	const tasks = (...list) => ({ tasks: list.map((task) => ({ phase: 1, exits: ["A1"], ...task })) });
	assert.match(errors(tasks({ id: "P1-1" }, { id: "P1-1" })), /duplicate task id/);
	assert.match(errors(tasks({ id: "P1-1", needs: ["P1-9"] })), /unknown task P1-9/);
	assert.match(errors(tasks({ id: "P1-1", exits: ["X"] })), /unknown exit X/);
	assert.match(errors(tasks({ id: "P1-1", needs: ["P1-2"] }, { id: "P1-2", needs: ["P1-1"] })), /cycle/);
	assert.match(errors(tasks({ id: "P1-1", needs: ["P1-2"], done: true }, { id: "P1-2" })), /done before P1-2/);
});

test("check does not let the loop stall silently", () => {
	const exits = [{ id: "A1", phase: 1, met: ["real.test.ts"] }, { id: "A2", phase: 2 }];
	assert.match(errors({ exits }), /every exit of phase 1 is met/);
	assert.match(errors({ tasks: [{ id: "P1-1", exits: ["A1"] }] }), /P1-1: no phase/);
});

test("next offers only unblocked, unclaimed work", () => {
	const ids = (list) => list.map((task) => task.id);
	const free = nextTasks(plan(), []);
	assert.deepEqual([ids(free.ready), ids(free.human), ids(free.blocked)], [["P1-2"], ["P1-4"], ["P1-3"]]);
	assert.deepEqual(ids(nextTasks(plan(), ["feat(P1-2): x"]).ready), []);
	assert.deepEqual(ids(nextTasks(plan(), ["docs: mention P1-2"]).ready), ["P1-2"]);
	assert.deepEqual(ids(nextTasks(plan({ phase: 2 }), []).ready), ["P1-2"], "work left over from an earlier phase stays visible");
	assert.deepEqual(ids(nextTasks(plan({ phase: 0 }), []).ready), []);
});

test("a title that changes behaviour claims a known task", () => {
	assert.deepEqual(checkTitle("feat(P1-2): x", plan()), []);
	assert.deepEqual(checkTitle("docs: x", plan()), []);
	assert.match(checkTitle("feat: x", plan())[0], /must claim a task/);
	assert.match(checkTitle("feat(P1-9): x", plan())[0], /not in/);
	assert.match(checkTitle("update stuff", plan())[0], /Conventional/);
});

test("gate passes only a reviewed, green, current head", () => {
	const sha = "a".repeat(40);
	const say = (body, author_association = "OWNER", login = "us") => ({ body, author_association, user: { login }, created_at: "2026-01-01T00:00:00Z" });
	const later = Date.parse("2026-01-01T02:00:00Z");
	const ok = {
		pr: { state: "open", draft: false, base: { ref: "main" }, head: { sha } },
		checks: [{ name: "check", conclusion: "success" }],
		behind: 0,
		comments: [say(`fine\nREVIEW pass ${sha}`)],
		reviews: [],
		externalReviewer: "outside",
		now: later,
	};
	assert.deepEqual(gate(ok), []);
	assert.match(gate({ ...ok, checks: [] })[0], /no CI/);
	assert.match(gate({ ...ok, checks: [{ name: "check", status: "in_progress", conclusion: null }] })[0], /in_progress/);
	const run = (id, conclusion) => ({ id, name: "check", conclusion });
	assert.deepEqual(gate({ ...ok, checks: [run(2, "success"), run(1, "cancelled")] }), []);
	assert.match(gate({ ...ok, checks: [run(2, "failure"), run(1, "success")] })[0], /failure/);
	assert.match(gate({ ...ok, behind: 2 })[0], /behind/);
	assert.match(gate({ ...ok, pr: { ...ok.pr, draft: true } })[0], /draft/);
	assert.match(gate({ ...ok, comments: [say(`REVIEW pass ${"b".repeat(40)}`)] })[0], /no review verdict/);
	assert.match(gate({ ...ok, comments: [say(`REVIEW pass ${sha}`, "NONE")] })[0], /no review verdict/);
	assert.match(gate({ ...ok, comments: [say(`REVIEW pass ${sha}`, "OWNER", "outside")] })[0], /no review verdict/);
	assert.match(gate({ ...ok, comments: [...ok.comments, say(`REVIEW fail ${sha}`)] })[0], /review failed/);

	// The external seat: its approval is not asked for, its opinions are answered, its silence holds nothing up for long.
	const opinion = (id, state, login = "outside") => ({ id, state, user: { login } });
	const answer = (id, ...by) => say(`not taken: ...\nEXTERNAL ${id} answered`, ...by);
	assert.match(gate({ ...ok, now: later - 1 })[0], /waiting for outside until 2026-01-01T02:00/);
	for (const state of ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"]) {
		const reviews = [opinion(7, state)];
		assert.match(gate({ ...ok, reviews })[0], /outside: review 7 is not answered/);
		assert.deepEqual(gate({ ...ok, reviews, comments: [...ok.comments, answer(7)], now: 0 }), []);
		assert.match(gate({ ...ok, reviews, comments: [...ok.comments, answer(7, "OWNER", "outside")] })[0], /not answered/);
	}
	assert.match(gate({ ...ok, reviews: [opinion(7, "COMMENTED"), opinion(8, "COMMENTED")], comments: [...ok.comments, answer(7)] })[0], /review 8/);
	assert.match(gate({ ...ok, reviews: [opinion(7, "APPROVED", "someone")], now: later - 1 })[0], /waiting for outside/);
});
