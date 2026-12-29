// What every test file of this package starts from.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { closeAll } from "./test-harness.ts";

/** A gate that breaks mostly leaves something waiting for good: that has to fail, not hang. */
export const test = (name: string, run: (t: TestContext) => Promise<void> | void, timeout = 10_000) =>
	nodeTest(name, { timeout }, (t) => {
		t.after(closeAll);
		return run(t);
	});

export function temporary(t: TestContext): string {
	const home = mkdtempSync(join(tmpdir(), "governance-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	return home;
}
