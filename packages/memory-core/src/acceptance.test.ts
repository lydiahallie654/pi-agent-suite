// The exits of Phase 1 in docs/plan.json, with real processes.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { MemoryStore } from "./index.ts";

const program = join(import.meta.dirname, "acceptance.child.ts");

function temporary(t: TestContext): string {
	const directory = mkdtempSync(join(tmpdir(), "memory-core-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

test("A1: captures, learns, recalls, dreams and undoes where no package is installed and no key is set", (t) => {
	const directory = temporary(t);
	cpSync(import.meta.dirname, join(directory, "src"), { recursive: true });
	writeFileSync(join(directory, "package.json"), '{ "type": "module" }');
	assert.equal(execFileSync(process.execPath, ["src/acceptance.child.ts", "flow"], { cwd: directory, env: {}, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" }), "flow done\n");
});

test("A2: a Dream killed while it merges leaves no half batch, and goes on without merging anything twice", { timeout: 20_000 }, async (t) => {
	const file = join(temporary(t), "memory.sqlite");
	const store = new MemoryStore(file);
	for (let i = 0; i < 30; i++)
		for (const part of ["host", "port"]) {
			const text = `service${i} ${part}${i}`;
			const message = store.addMessage({ session: `s${i}`, entry: part, at: Date.UTC(2026, 11, 1), text });
			store.learned([message]);
			store.add({ kind: "fact", content: text, terms: [`service${i}`, `服务${i}`], evidence: [{ message, quote: text }] });
		}
	const before = store.export().memories;
	store.close();

	const child = spawn(process.execPath, [program, "dream", file, "stop"], { stdio: ["ignore", "pipe", "inherit"] });
	t.after(() => child.kill("SIGKILL"));
	assert.equal(String((await once(child.stdout, "data"))[0]), "merging\n");
	child.kill("SIGKILL");
	await once(child, "exit");

	const again = new MemoryStore(file);
	const check = new DatabaseSync(file, { readOnly: true });
	assert.equal(check.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
	check.close();
	const active = () => again.export().memories.filter((memory) => !memory.retiredAt);
	const pair = (i: number) => `service${i} host${i} + service${i} port${i}`;
	const batch = Array.from({ length: 20 }, (_, i) => pair(i));
	const rest = before.slice(40).map(({ content }) => content);
	assert.deepEqual(active().map(({ content }) => content).sort(), [...batch, ...rest].sort(), "the first batch is there, and nothing of the second");

	const result = JSON.parse(execFileSync(process.execPath, [program, "dream", file], { encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" }));
	assert.deepEqual([result.id, result.finished, result.merged], [1, true, 10], "the same program started again finishes the same Dream");
	assert.deepEqual(active().map(({ content }) => content).sort(), Array.from({ length: 30 }, (_, i) => pair(i)).sort());
	assert.ok(active().every(({ evidence }) => evidence.length === 2));
	assert.deepEqual(again.undoDream(1), { restored: 60, kept: 0 });
	assert.deepEqual(again.export().memories, before);
});
