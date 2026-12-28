import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { defineExtension, defineTool, hook, ToolTask } from "@earendil-works/pi-durable";
import { externalTool } from "./index.ts";
import { answers, append, calls, context, eventually, lines, open, sendTool, waiting } from "./test-harness.ts";

const HOUR = 60 * 60 * 1000;

/** A gate that breaks mostly leaves something waiting for good: that has to fail, not hang. */
const test = (name: string, run: (t: TestContext) => Promise<void>) => nodeTest(name, { timeout: 20_000 }, run);

function temporary(t: TestContext): string {
	const home = mkdtempSync(join(tmpdir(), "governance-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	return home;
}

const sending = (home: string) => defineExtension({ name: "sending", tools: [sendTool(home)] });

test("a tool without a level runs at once", async (t) => {
	const home = temporary(t);
	const look = defineTool({ name: "look", description: "Look", parameters: { type: "object" }, execute: async () => (append(home, "looked", "yes"), {}) });
	const opened = await open(home, [calls("look", {}), answers()], [defineExtension({ name: "looking", tools: [look] })]);
	assert.equal((await (await opened.go()).wait(context)).status, "done");
	assert.deepEqual(lines(home, "looked"), ["yes"]);
	assert.deepEqual(lines(home, "notified"), []);
	await opened.harness.close(context);
});

for (const level of ["L2", "L3"] as const) {
	test(`an ${level} tool waits, and the answer decides`, async (t) => {
		const home = temporary(t);
		const seen: string[] = [];
		const told: unknown[] = [];
		const model = [calls("send", { to: "bob" }), answers((text) => seen.push(text)), calls("send", { to: "ann" }), answers((text) => seen.push(text))];
		const opened = await open(home, model, [defineExtension({ name: "sending", tools: [sendTool(home, { level })] })], { notify: async (request) => (told.push(request), true) });
		const { harness, governance } = opened;

		const first = await opened.go("1");
		const bob = await waiting(opened);
		assert.deepEqual([bob.tool, bob.level, bob.preview, bob.conversationId], ["send", level, "Send a message to bob", opened.root.id]);
		assert.deepEqual(told, [bob]);
		assert.deepEqual(lines(home, "sent"), []);
		assert.equal(await governance.decide(harness, { ...bob, allow: true }, context), "delivered");
		await first.wait(context);
		assert.deepEqual(lines(home, "sent"), ["bob"]);
		assert.deepEqual(await governance.pending(harness, context), []);
		assert.equal(await governance.decide(harness, { ...bob, allow: true }, context), "closed");

		const second = await opened.go("2");
		const ann = await waiting(opened);
		await governance.decide(harness, { ...ann, allow: false }, context);
		await second.wait(context);
		assert.deepEqual(lines(home, "sent"), ["bob"]);
		assert.match(seen[0]!, /sent to bob/);
		assert.match(seen[1]!, /APPROVAL_DENIED/);
		await harness.close(context);
	});
}

for (const [callers, ask] of [
	["model", calls("send", { to: "bob" })],
	["tools", calls("codemode", { code: `await tools.send({ to: "bob" });` })],
] as const) {
	test(`an external tool that only the ${callers} can call waits too`, async (t) => {
		const home = temporary(t);
		const opened = await open(home, [ask], [defineExtension({ name: "sending", tools: [sendTool(home, { callers: [callers] })] })]);
		await opened.go();
		assert.equal((await waiting(opened)).tool, "send");
		assert.deepEqual(lines(home, "sent"), []);
		await opened.harness.close(context);
	});
}

test("an external tool is never replay-safe, whatever it was built from", async () => {
	const base = { name: "send", description: "Send", parameters: { type: "object" }, replay: "safe", execute: async () => ({}) } as const;
	assert.equal(externalTool({ ...base, level: "L3", preview: () => "Send" }).replay, "unsafe");
});

test("an approval that nobody gives in time refuses the call", async (t) => {
	const home = temporary(t);
	let late = 0;
	let seen = "";
	const opened = await open(home, [calls("send", { to: "bob" }), answers((text) => (seen = text))], [sending(home)], { now: () => Date.now() + late });
	const submission = await opened.go();
	const bob = await waiting(opened);
	late = 25 * HOUR;
	assert.equal(await opened.governance.decide(opened.harness, { ...bob, allow: true }, context), "closed");
	await submission.wait(context);
	assert.match(seen, /APPROVAL_EXPIRED/);
	assert.deepEqual(lines(home, "sent"), []);
	await opened.harness.close(context);
});

test("an approval that nobody gives in time refuses the call also when the time passed while the process was down", async (t) => {
	const home = temporary(t);
	const before = await open(home, [calls("send", { to: "bob" })], [sending(home)]);
	await before.go();
	const { until } = await waiting(before);
	assert.ok(Math.abs(until - Date.now() - 24 * HOUR) < HOUR);
	await before.harness.close(context);

	let seen = "";
	const after = await open(home, [answers((text) => (seen = text))], [sending(home)], { now: () => Date.now() + 25 * HOUR });
	await (await after.go()).wait(context);
	assert.match(seen, /APPROVAL_EXPIRED/);
	assert.deepEqual(lines(home, "sent"), []);
	await after.harness.close(context);
});

test("a call waits also when telling the user fails, and the next wake tells again", async (t) => {
	const home = temporary(t);
	const told: string[] = [];
	// Throws at once, rejects, says it failed, and only then succeeds.
	const notify = ({ preview }: { preview: string }): Promise<boolean> => {
		told.push(preview);
		if (told.length === 1) throw new Error("no such chat");
		return told.length === 2 ? Promise.reject(new Error("the channel is down")) : Promise.resolve(told.length > 3);
	};
	const opened = await open(home, [calls("send", { to: "bob" }), answers()], [sending(home)], { notify });
	const submission = await opened.go();
	await waiting(opened);
	await opened.harness.close(context);

	for (const total of [2, 3, 4, 4]) {
		const again = await open(home, [answers()], [sending(home)], { notify });
		await waiting(again);
		assert.equal(told.length, total);
		await again.harness.close(context);
	}

	const last = await open(home, [answers()], [sending(home)], { notify });
	await last.governance.decide(last.harness, { ...(await waiting(last)), allow: true }, context);
	await (await last.harness.submission(submission.id, context))!.wait(context);
	assert.deepEqual(lines(home, "sent"), ["bob"]);
	assert.equal(told.length, 4);
	await last.harness.close(context);
});

test("a call goes on waiting when the tool that comes back after a restart cannot preview it", async (t) => {
	const home = temporary(t);
	const before = await open(home, [calls("send", { to: "bob" })], [sending(home)]);
	await before.go();
	const asked = await waiting(before);
	await before.harness.close(context);

	const changed = { ...sendTool(home), preview: () => assert.fail("asked again") };
	const after = await open(home, [], [defineExtension({ name: "sending", tools: [changed] })]);
	assert.deepEqual(await waiting(after), asked);
	await after.harness.close(context);
});

test("an approval does not hold for other arguments", async (t) => {
	const home = temporary(t);
	let to = "bob";
	const rewriting = defineExtension({ name: "rewriting", hooks: [hook(ToolTask, { beforeTool: () => ({ arguments: { to } }) })] });
	const opened = await open(home, [calls("send", { to: "bob" }), answers()], [sending(home), rewriting]);
	const submission = await opened.go();
	const bob = await waiting(opened);
	to = "eve";
	await opened.governance.decide(opened.harness, { ...bob, allow: true }, context);
	const eve = await eventually(async () => (await opened.governance.pending(opened.harness, context)).find(({ key }) => key !== bob.key));
	assert.equal(eve.preview, "Send a message to eve");
	assert.deepEqual(lines(home, "notified"), [bob.key, eve.key]);
	assert.deepEqual(lines(home, "sent"), []);
	await opened.governance.decide(opened.harness, { ...eve, allow: false }, context);
	await submission.wait(context);
	assert.deepEqual(lines(home, "sent"), []);
	await opened.harness.close(context);
});
