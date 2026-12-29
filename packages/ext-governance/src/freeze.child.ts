// One process of the freeze test in crash.test.ts. `freeze`: one conversation waits for approval, another works, and the
// switch is on, but nothing has been stopped yet when the test kills the process. `restart`: comes up frozen.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { answers, append, calls, context, eventually, lines, open, sendTool, waiting } from "./test-harness.ts";

const [home, mode] = process.argv.slice(2) as [string, "freeze" | "restart"];

const work = defineTool({
	name: "work",
	description: "Work, whatever happens",
	parameters: { type: "object" },
	replay: "safe", // a restart alone would run it again
	execute: async () => {
		append(home, "work", "started");
		return new Promise<never>(() => {});
	},
});
const extensions = [defineExtension({ name: "working", tools: [work, sendTool(home)] })];

if (mode === "freeze") {
	const opened = await open(home, [calls("send", { to: "bob" }), calls("work", {})], extensions);
	await opened.go();
	const request = await waiting(opened);
	const model = (await opened.root.agent(context)).model!;
	const other = await opened.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model } }, context);
	await other.submit({ type: "input", content: "go" }, context);
	await eventually(() => lines(home, "work")[0]);
	writeFileSync(join(home, ".killswitch"), "");
	process.send!({ waiting: request });
} else {
	const opened = await open(home, [answers()], extensions);
	const { harness, governance } = opened;
	await governance.start(harness, context);
	const request = await waiting(opened);
	const live = (await harness.inspect(context)).tasks.filter(({ record }) => record.conversationId !== opened.root.id).length;
	await governance.unfreeze(harness, context);
	const delivered = await governance.decide(harness, { ...request, allow: true }, context);
	const { status } = await (await opened.go()).wait(context);
	process.send!({ waiting: request, live, delivered, status });
}
