// daemon.test.ts 的一个进程：停在一次工具调用或委派调研的途中，或者只重启并看它续完。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { startDaemon } from "./daemon.ts";
import { Research } from "./research.ts";

const [scenario, mode, home, url] = process.argv.slice(2) as ["bash" | "web_fetch" | "research", "hang" | "resume", string, string];
const args = { bash: { command: "touch started; sleep 30" }, web_fetch: { url }, research: { question: "What is Pi?" } };
const call = fauxToolCall(scenario, args[scenario]);
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
faux.setResponses(
	Array(10).fill((request: { messages: { role: string; content: unknown }[] }) => {
		const last = JSON.stringify(request.messages.at(-1)!.content);
		if (last.includes("go")) return fauxAssistantMessage([call], { stopReason: "toolUse" });
		if (last.includes("What is Pi?") && !last.includes("[Background research]")) {
			if (mode === "resume") return fauxAssistantMessage("found after the restart");
			process.send!("hanging");
			return new Promise(() => {});
		}
		return fauxAssistantMessage("answered");
	}),
);
if (mode === "hang") {
	// 停在最容易重复的时刻：调研任务已建，工具调用还没有结果，重启后会重跑
	const [research] = Research.tools!;
	const { execute } = research;
	research.execute = async (...args) => (await execute(...args), new Promise<never>(() => {}));
}
const { harness, root } = await startDaemon({ home, models });

if (mode === "hang") {
	await root.submit({ type: "input", content: "go" }, context);
	if (scenario === "bash") {
		while (!existsSync(join(home, "workspace", "started"))) await sleep(20);
		process.send!("hanging");
	}
} else {
	while ((await harness.inspect(context)).tasks.length) await sleep(20);
	const { items } = await root.entries({ order: "ascending" }, 50, undefined, context);
	process.send!(items.map((entry) => ({ kind: entry.kind, json: JSON.stringify(entry) })));
	await harness.close(context);
	process.disconnect();
}
