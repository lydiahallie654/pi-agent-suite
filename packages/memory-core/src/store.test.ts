import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { MemoryStore, SCHEMA_VERSION } from "./index.ts";

function place(t: TestContext) {
	const directory = mkdtempSync(join(tmpdir(), "memory-core-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const file = (name: string) => join(directory, name);
	return { file, open: (name = "memory.sqlite") => new MemoryStore(file(name)) };
}
const said = (store: MemoryStore, text: string, entry = text) => ({ message: store.addMessage({ session: "s1", entry, at: 1_000, text }), quote: text });
const contents = (found: { content: string }[]) => found.map((memory) => memory.content);

test("a memory is on record with the user's own words after the store is closed and opened again", (t) => {
	const { file, open } = place(t);
	const first = open();
	const id = first.add({ kind: "fact", content: "The Atlas database listens on port 5433", terms: ["数据库端口"], evidence: [said(first, "Atlas 的数据库端口是 5433", "e1")] }, 2_000);
	first.close();
	const store = open();
	assert.deepEqual(store.memory(id), { id, kind: "fact", content: "The Atlas database listens on port 5433", terms: ["数据库端口"], createdAt: 2_000 });
	assert.deepEqual(store.evidence(id).map((row) => ({ ...row })), [
		{ message: 1, quote: "Atlas 的数据库端口是 5433", session: "s1", entry: "e1", at: 1_000, text: "Atlas 的数据库端口是 5433" },
	]);
	const other = new DatabaseSync(file("memory.sqlite"), { readOnly: true });
	assert.equal(other.prepare("PRAGMA journal_mode").get()!.journal_mode, "wal");
	other.close();
});

test("the same message handed over twice is one message", (t) => {
	const store = place(t).open();
	assert.equal(said(store, "use tabs", "e1").message, said(store, "use tabs", "e1").message);
	assert.equal(store.export().messages.length, 1);
});

test("a memory without evidence, or resting on a message not on record, leaves nothing behind", (t) => {
	const store = place(t).open();
	assert.throws(() => store.add({ kind: "fact", content: "made up", terms: [], evidence: [] }), /needs evidence/);
	assert.throws(() => store.add({ kind: "fact", content: "made up", terms: [], evidence: [{ message: 7, quote: "made up" }] }), /FOREIGN KEY/);
	assert.deepEqual(store.export().memories, []);
	assert.deepEqual(store.search("made up", 5), []);
});

test("search finds Chinese inside a sentence, English in any case, and a memory by its other terms", (t) => {
	const store = place(t).open();
	const add = (content: string, ...terms: string[]) => store.add({ kind: "fact", content, terms, evidence: [said(store, content)] });
	add("家里的路由器密码贴在冰箱上");
	add("WireGuard runs on the NAS", "组网");
	add("周报每周五发给团队");
	assert.deepEqual(contents(store.search("路由器在哪", 5)), ["家里的路由器密码贴在冰箱上"]);
	assert.deepEqual(contents(store.search("where is wireguard?", 5)), ["WireGuard runs on the NAS"]);
	assert.deepEqual(contents(store.search("组网方案", 5)), ["WireGuard runs on the NAS"]);
	assert.deepEqual(contents(store.search('" OR *', 5)), []);
	assert.deepEqual(contents(store.search("?!", 5)), []);
});

test("a replaced memory leaves search and points to what replaced it", (t) => {
	const store = place(t).open();
	const old = store.add({ kind: "fact", content: "port 5432", terms: [], evidence: [said(store, "port 5432")] });
	const now = store.add({ kind: "fact", content: "port 5433", terms: [], evidence: [said(store, "port 5433")] });
	store.retire(old, now, 3_000);
	assert.deepEqual(contents(store.search("port", 5)), ["port 5433"]);
	assert.deepEqual([store.memory(old)?.retiredAt, store.memory(old)?.replacedBy], [3_000, now]);
	assert.throws(() => store.retire(old), /not in use/);
});

test("a transaction that throws leaves nothing", (t) => {
	const store = place(t).open();
	assert.throws(() => store.transaction(() => {
		store.add({ kind: "fact", content: "half", terms: [], evidence: [said(store, "half")] });
		throw new Error("stop");
	}), /stop/);
	assert.deepEqual(store.export(), { schema: SCHEMA_VERSION, messages: [], memories: [], dreams: [] });
	assert.deepEqual(store.search("half", 5), []);
});

test("a backup opens as a store of its own and never overwrites; the export has everything", (t) => {
	const { file, open } = place(t);
	const store = open();
	const old = store.add({ kind: "preference", content: "用 pnpm", terms: [], evidence: [said(store, "用 pnpm")] }, 2_000);
	store.retire(old, store.add({ kind: "preference", content: "用 npm", terms: ["package manager"], evidence: [said(store, "改用 npm")] }, 3_000), 3_000);
	store.finishDream(store.startDream(4_000), 5_000);
	store.undoDream(1, 6_000);
	store.startDream(7_000);
	store.backup(file("copy.sqlite"));
	assert.throws(() => store.backup(file("copy.sqlite")), /already exists/);
	store.add({ kind: "fact", content: "said after the backup", terms: [], evidence: [said(store, "later")] });

	const copy = open("copy.sqlite");
	assert.deepEqual(contents(copy.search("npm", 5)), ["用 npm"]);
	assert.deepEqual(JSON.parse(JSON.stringify(copy.export())), {
		schema: SCHEMA_VERSION,
		messages: [
			{ id: 1, session: "s1", entry: "用 pnpm", at: 1_000, text: "用 pnpm" },
			{ id: 2, session: "s1", entry: "改用 npm", at: 1_000, text: "改用 npm" },
		],
		memories: [
			{ id: 1, kind: "preference", content: "用 pnpm", terms: [], createdAt: 2_000, retiredAt: 3_000, replacedBy: 2, evidence: [{ message: 1, quote: "用 pnpm" }] },
			{ id: 2, kind: "preference", content: "用 npm", terms: ["package manager"], createdAt: 3_000, evidence: [{ message: 2, quote: "改用 npm" }] },
		],
		dreams: [{ id: 1, startedAt: 4_000, finishedAt: 5_000, undoneAt: 6_000 }, { id: 2, startedAt: 7_000 }],
	});
});

test("a store from a newer version is refused and left as it was", (t) => {
	const { file, open } = place(t);
	open().close();
	const newer = new DatabaseSync(file("memory.sqlite"));
	newer.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
	newer.close();
	const before = readFileSync(file("memory.sqlite"));
	assert.throws(() => open(), /newer than/);
	assert.deepEqual(readFileSync(file("memory.sqlite")), before);
});
