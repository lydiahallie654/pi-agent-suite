// The premise the suite rests on, checked against the pinned Pi Durable with real processes and no API key:
// a tool call parked for approval survives SIGKILL, and runs exactly once after approval.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("a parked approval survives SIGKILL and the tool runs once", { timeout: 60_000 }, async (t) => {
	const directory = mkdtempSync(join(tmpdir(), "durable-resume-"));
	const effects = join(directory, "effects.txt");
	const start = (mode: string) => {
		const child = fork(new URL("durable-resume.child.ts", import.meta.url), [mode, join(directory, "session.sqlite"), effects]);
		t.after(() => child.kill("SIGKILL"));
		return child;
	};
	t.after(() => rmSync(directory, { recursive: true, force: true }));

	const first = start("park");
	assert.deepEqual((await once(first, "message"))[0], "parked");
	first.kill("SIGKILL");
	await once(first, "exit");
	assert.equal(existsSync(effects), false);

	const [result] = await once(start("approve"), "message");
	assert.deepEqual(result, { delivered: "delivered", status: "done" });
	assert.equal(readFileSync(effects, "utf8"), "ran\n");
});
