// One process of crash.test.ts, killed by the test. It reports the call that waits, and approves it when told to.
// `send` in mode "hang" never returns, like a request whose response has not arrived when the process dies.
import { defineExtension } from "@earendil-works/pi-durable";
import { answers, calls, context, open, sendTool, waiting } from "./test-harness.ts";

const [home, model, hang] = process.argv.slice(2) as [string, "asks" | "scripts" | "answers" | "asks again" | "stops", "hang" | undefined];

const script = calls("codemode", { code: `await tools.send({ to: "bob" });` });
const seen = answers((text) => process.send!({ seen: text }));
const replies = { asks: [calls("send", { to: "bob" }), seen], scripts: [script, seen], answers: [seen], "asks again": [answersThenAsks(), seen], stops: [seen] }[model];

/** Shows what the model was told about the interrupted call, then calls the tool again. */
function answersThenAsks() {
	return (request: any, ...rest: any[]) => {
		(seen as any)(request, ...rest);
		return calls("send", { to: "bob" }) as any;
	};
}

const opened = await open(home, replies, [defineExtension({ name: "sending", tools: [sendTool(home, { then: async () => {
	process.send!("sent");
	if (hang) await new Promise(() => {});
} })] })]);
if (model === "stops") {
	// What the last process left is stopped before it goes on, by the switch or by the user.
	const { harness, governance, root } = opened;
	await (governance.isFrozen() ? governance.start(harness, context) : root.abort(context));
	await governance.unfreeze(harness, context);
	await (await opened.go("request-2")).wait(context);
}
const submission = await opened.go();
const request = await waiting(opened);
process.send!({ waiting: request });

process.on("message", async () => {
	const delivered = await opened.governance.decide(opened.harness, { ...request, allow: true }, context);
	const { status } = await submission.wait(context);
	process.send!({ delivered, status });
});
