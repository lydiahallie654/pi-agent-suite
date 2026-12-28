import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { type Conversation, createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { parseConfig } from "./config.ts";
import { Research } from "./research.ts";
import { createWebTools } from "./web.ts";

/** `home` 是套件目录，默认 `~/.pi-agent-suite` */
export async function startDaemon({ home, models }: { home: string; models: Models }): Promise<{ harness: Harness; root: Conversation }> {
	const config = parseConfig(readFileSync(join(home, "suite.yaml"), "utf8"));
	const { provider, modelId } = config.model;
	if (!models.getModel(provider, modelId)) throw new Error(`suite.yaml: unknown model ${provider}/${modelId}`);
	const tavilyKey = config.search && process.env.TAVILY_API_KEY;
	if (config.search && !tavilyKey) throw new Error("suite.yaml: search: tavily needs TAVILY_API_KEY");

	const registry = createRegistry();
	registry.install(CodingTools);
	registry.install(createWebTools(tavilyKey));
	registry.install(Research);

	const workspace = join(home, "workspace");
	mkdirSync(workspace, { recursive: true });
	mkdirSync(join(home, "durable"), { recursive: true });
	const harness = await Harness.open(
		await openNodeSqliteStorage(join(home, "durable", "durable.sqlite")),
		{
			models,
			registry,
			env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? workspace }),
			onReport: (report) => console.error(report.kind, report.error),
		},
		context,
	);
	const root = await harness.root(context);
	await root.configure({ model: config.model }, context); // 会话里存着上次的模型，以 suite.yaml 为准
	harness.resume();
	return { harness, root };
}
