// What the tests that came with src/memory leave open, as pi-memory-evolution tests it through Pi's terminal program.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MemoryStore } from "./memory/memory-store.ts";
import { evolveRouted } from "./memory/scheduler.ts";

const model = { provider: "faux", id: "m", cost: { input: 0, output: 0 } };
const host = { model, modelRegistry: { getAvailable: () => [model] } } as unknown as ExtensionContext;
const never = new AbortController().signal;

function open(t: TestContext): MemoryStore {
	const directory = mkdtempSync(join(tmpdir(), "memory-core-"));
	const store = new MemoryStore(directory);
	t.after(() => {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	});
	return store;
}

test("no model is asked while the host does not allow it, and what was said is learned once it does", async (t) => {
	const store = open(t);
	store.capture({ id: "user:s1:e1", scope: "suite", kind: "user", content: "以后提交信息都写英文", createdAt: new Date().toISOString() });
	let asked = 0;
	const learn = (allowed: boolean) =>
		evolveRouted(store, "user:s1:e1", host, never, async () => {
			asked++;
			return { model: "faux/m", text: '{"memories":[{"kind":"preference","content":"提交信息写英文"}]}' };
		}, false, undefined, { allow: async () => allowed });
	await assert.rejects(learn(false));
	assert.deepEqual([asked, store.readMemories()], [0, []]);
	assert.equal(await learn(true), true);
	assert.deepEqual([asked, store.readMemories().map(({ content }) => content)], [1, ["提交信息写英文"]]);
});

test("a Dream leaves alone what changed after it was read", (t) => {
	const store = open(t);
	store.capture({ id: "compact:s1:e1", scope: "suite", kind: "summary", content: "## Critical Context\n- Atlas listens on port 5432.", createdAt: new Date().toISOString() });
	const [read] = store.readMemories();
	store.act(read!.id, "correct", "Atlas listens on port 5433.");
	const retired = { ...read!, status: "forgotten" as const, revision: read!.revision + 1 };
	assert.equal(store.applyDream([retired], new Map([[read!.id, read!.revision]]), "model", "Dream 00000000 merge"), undefined);
	assert.deepEqual(store.readMemories().map(({ content, status }) => [content, status]), [["Atlas listens on port 5433.", "confirmed"]]);
	const [now] = store.readMemories();
	assert.ok(store.applyDream([{ ...now!, status: "forgotten", revision: now!.revision + 1 }], new Map([[now!.id, now!.revision]]), "model", "Dream 00000000 merge"));
	assert.equal(store.readMemories().filter(({ status }) => status !== "forgotten").length, 0);
});
