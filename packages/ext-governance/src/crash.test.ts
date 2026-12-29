// Exits A3, A5 and A6 with real processes, killed while a call waits for approval, was just sent, or is being stopped.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ApprovalRequest } from "./index.ts";
import { lines } from "./test-harness.ts";

function setup(t: TestContext) {
	const home = mkdtempSync(join(tmpdir(), "governance-crash-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const start = (...args: string[]) => run("crash.child.ts", ...args);
	const run = (file: string, ...args: string[]) => {
		const child = fork(new URL(file, import.meta.url), [home, ...args]);
		t.after(() => child.kill("SIGKILL"));
		const messages: any[] = [];
		child.on("message", (message) => messages.push(message));
		/** The next message that `pick` accepts. */
		const next = async <T>(pick: (message: any) => T | undefined): Promise<T> => {
			for (;;) {
				while (messages.length > 0) {
					const picked = pick(messages.shift());
					if (picked !== undefined) return picked;
				}
				await Promise.race([once(child, "message"), once(child, "exit").then(() => assert.fail("the process ended early"))]);
			}
		};
		return {
			waiting: () => next<ApprovalRequest>((message) => message.waiting),
			sent: () => next((message) => (message === "sent" ? true : undefined)),
			seen: () => next<string>((message) => message.seen),
			ended: () => next<any>((message) => (message.status ? message : undefined)),
			approve: () => child.send("approve"),
			kill: async () => {
				child.kill("SIGKILL");
				await once(child, "exit");
			},
		};
	};
	return { home, start, run };
}

for (const [who, model] of [["the model", "asks"], ["a code mode script", "scripts"]] as const) {
	test(`a call of ${who} that waits for approval survives SIGKILL, and runs once when approved`, { timeout: 20_000 }, async (t) => {
		const { home, start } = setup(t);
		const first = start(model);
		const asked = await first.waiting();
		await first.kill();

		// Twice, as one restart alone would not show a question that is asked again from then on.
		const second = start("answers");
		assert.deepEqual(await second.waiting(), asked);
		await second.kill();

		const third = start("answers");
		assert.deepEqual(await third.waiting(), asked);
		assert.deepEqual(lines(home, "sent"), []);
		third.approve();
		assert.deepEqual(await third.ended(), { delivered: "delivered", status: "done" });
		assert.deepEqual(lines(home, "sent"), ["bob"]);
		assert.deepEqual(lines(home, "notified"), [asked.key]);
	});
}

test("a call that was sent when the process died is not repeated: the model learns it was interrupted, and asks again", { timeout: 20_000 }, async (t) => {
	const { home, start } = setup(t);
	const first = start("asks", "hang");
	const asked = await first.waiting();
	first.approve();
	await first.sent();
	await first.kill();

	const second = start("asks again");
	assert.match(await second.seen(), /was interrupted and may have partially run/);
	const again = await second.waiting();
	assert.notEqual(again.taskId, asked.taskId);
	assert.deepEqual(lines(home, "sent"), ["bob"]);

	second.approve();
	assert.equal((await second.ended()).status, "done");
	assert.deepEqual(lines(home, "sent"), ["bob", "bob"]);
	assert.deepEqual(lines(home, "notified"), [asked.key, asked.key]);
});

for (const [who, model] of [["the model", "asks"], ["a code mode script", "scripts"]] as const)
	for (const what of ["a freeze", "the user"] as const)
		test(`a call of ${who} that was sent when the process died, and that ${what} stops after the restart, may have run: the model learns it`, { timeout: 10_000 }, async (t) => {
			const { home, start } = setup(t);
			const first = start(model, "hang");
			await first.waiting();
			first.approve();
			await first.sent();
			await first.kill();

			if (what === "a freeze") writeFileSync(join(home, ".killswitch"), "");
			assert.match(await start("stops").seen(), /was aborted and may have partially run/);
			assert.deepEqual(lines(home, "sent"), ["bob"]);
		});

test("a freeze that the process did not live to finish is finished after the restart, and keeps the call that waits", { timeout: 20_000 }, async (t) => {
	const { home, run } = setup(t);
	const first = run("freeze.child.ts", "freeze");
	const asked = await first.waiting();
	await first.kill();

	const { waiting, ...rest } = await run("freeze.child.ts", "restart").ended();
	assert.deepEqual(waiting, asked);
	assert.deepEqual(rest, { live: 0, delivered: "delivered", status: "done" });
	assert.deepEqual(lines(home, "work"), ["started"]);
	assert.deepEqual(lines(home, "sent"), ["bob"]);
	assert.deepEqual(lines(home, "notified"), [asked.key]);
});
