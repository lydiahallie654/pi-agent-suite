import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { dream, MemoryStore, type MemoryHost, type MemoryKind } from "./index.ts";

const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 11, 1);
const usage: Usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function empty(t: TestContext) {
	const directory = mkdtempSync(join(tmpdir(), "memory-core-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const store = new MemoryStore(join(directory, "memory.sqlite"));
	let entry = 0;
	const said = (session: string, day: number, text: string) => ({ message: store.addMessage({ session, entry: String(++entry), at: START + day * DAY, text }), quote: text });
	const add = (content: string, evidence: { message: number; quote: string }[], kind: MemoryKind = "preference") => store.add({ kind, content, terms: ["提交信息", "commit message"], evidence });
	const habits = () => store.habits().map(({ content, sessions }) => [content, sessions]);
	return { store, said, add, habits };
}

test("a preference said in three sessions over a week or more is a habit", (t) => {
	const { store, said, add, habits } = empty(t);
	const english = add("提交信息写英文", [said("s1", 0, "提交信息写英文"), said("s2", 7, "英文提交信息")]);
	add("用 tab 缩进", [said("s1", 0, "用 tab"), said("s1", 8, "用 tab"), said("s1", 9, "用 tab")]);
	add("今天先别推送", [said("s4", 0, "先别推"), said("s5", 0, "别推"), said("s6", 6, "先别推")]);
	add("博客用 Astro", [said("s1", 0, "Astro"), said("s2", 4, "Astro"), said("s3", 9, "Astro")], "fact");
	assert.deepEqual(habits(), []);
	store.addEvidence(english, said("s3", 3, "还是英文提交信息"));
	assert.deepEqual(habits(), [["提交信息写英文", 3]]);
	store.retire(english, add("提交信息写中文", [said("s7", 10, "提交信息改成中文")]));
	assert.deepEqual(habits(), []);
});

test("a Dream adds up what was said in different words, and undo takes the habit back", async (t) => {
	const { store, said, add, habits } = empty(t);
	add("提交信息写英文", [said("s1", 0, "提交信息写英文"), said("s1", 0, "英文")]);
	add("commit message 用英文", [said("s2", 4, "commit message 用英文")]);
	add("提交信息一律英文", [said("s3", 8, "提交信息一律英文")]);
	let calls = 0;
	const host: MemoryHost = {
		models: [{ id: "first" } as Model<Api>],
		allow: () => true,
		complete: async (_model, _prompt, input) => {
			assert.ok(++calls < 20, "asks without end");
			const [group] = (JSON.parse(input) as { groups: { records: { id: number }[] }[] }).groups;
			return { text: JSON.stringify({ operations: [{ merge: group!.records.map(({ id }) => id), kind: "preference", content: "提交信息写英文" }] }), usage };
		},
	};
	assert.deepEqual(habits(), []);
	const run = await dream(store, host, new AbortController().signal);
	assert.deepEqual(habits(), [["提交信息写英文", 3]]);
	store.undoDream(run!.id);
	assert.deepEqual(habits(), []);
});
