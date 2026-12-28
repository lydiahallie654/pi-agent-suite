// One process of durable-resume.test.ts: opens the storage, drives the run to a parked approval or through it.
import { appendFileSync } from "node:fs";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineSignal, defineTool, Harness, hook, ToolTask } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { bool, obj } from "@earendil-works/pi-schema";

const [mode, database, effects] = process.argv.slice(2) as [string, string, string];

const Approval = defineSignal({ name: "test.approval", version: 1, schema: obj({ allow: bool() }) });
const registry = createRegistry();
registry.install(
	defineExtension({
		name: "gated",
		tools: [
			defineTool({
				name: "effect",
				description: "Leave a mark",
				parameters: obj({}),
				execute: async () => {
					appendFileSync(effects, "ran\n");
					return { output: [{ type: "text", text: "done" }] };
				},
			}),
		],
		hooks: [
			hook(ToolTask, {
				beforeTool: async (_call, api, ctx) => {
					const state = await api.readSignal(Approval, "approval", ctx);
					if (state === undefined) return { sleep: { signals: [Approval.key("approval")] } };
					return state.kind === "value" && state.value.allow ? undefined : { block: "denied" };
				},
			}),
		],
	}),
);

const faux = fauxProvider();
const model = faux.getModel();
const models = createModels();
models.setProvider(faux.provider);
faux.setResponses(
	mode === "park"
		? [fauxAssistantMessage([fauxToolCall("effect", {})], { stopReason: "toolUse" })]
		: [fauxAssistantMessage("finished")],
);

const harness = await Harness.open(await openNodeSqliteStorage(database), { models, registry }, context);
const root = await harness.root(context, { agent: { model: { provider: model.provider, modelId: model.id } } });
const submission = await root.submit({ type: "input", content: "go", requestId: "request-1" }, context);

const graph = await harness.watchTaskGraph(context);
const parked = await new Promise<Parameters<typeof harness.signal>[0]>((resolve) => {
	graph.start(async (call) => {
		if (call.kind !== "value") return;
		for (const node of Object.values(call.value.tasks)) if (node.state.status === "sleeping") resolve(node.id);
	});
});

if (mode === "park") {
	process.send!("parked");
	setInterval(() => {}, 1000); // stay alive until killed
} else {
	const delivered = await harness.signal(parked, Approval, "approval", { allow: true }, context);
	const settled = await submission.wait(context);
	await harness.close(context);
	process.send!({ delivered, status: settled.status });
	process.disconnect();
}
