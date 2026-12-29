import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { type Conversation, createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { type ApprovalRequest, createGovernance, createMail, type Governance } from "@pi-agent-suite/ext-governance";
import { GOVERNANCE, parseConfig } from "./config.ts";
import { createResearch } from "./research.ts";
import { createWebTools } from "./web.ts";

export interface Daemon {
	readonly harness: Harness;
	readonly root: Conversation;
	/** 审批与急停的入口；suite.yaml 裁掉 ext-governance 时没有 */
	readonly governance: Governance | undefined;
}

/** `home` 是套件目录，默认 `~/.pi-agent-suite` */
export async function startDaemon({ home, models }: { home: string; models: Models }): Promise<Daemon> {
	const config = parseConfig(readFileSync(join(home, "suite.yaml"), "utf8"));
	const { provider, modelId } = config.model;
	if (!models.getModel(provider, modelId)) throw new Error(`suite.yaml: unknown model ${provider}/${modelId}`);
	const tavilyKey = config.search && process.env.TAVILY_API_KEY;
	if (config.search && !tavilyKey) throw new Error("suite.yaml: search: tavily needs TAVILY_API_KEY");

	const governance =
		config.extensions?.includes(GOVERNANCE) === false
			? undefined
			: createGovernance({
					home,
					notify: async (request) => logApproval("pending", request),
					restoreSchedules: async () => {}, // 现在还没有哪个扩展有定时任务
				});
	if (config.mail && !governance) throw new Error(`suite.yaml: mail needs ${GOVERNANCE}, which asks before a mail leaves`);
	const registry = createRegistry();
	registry.install(CodingTools);
	registry.install(createWebTools(tavilyKey));
	registry.install(createResearch(() => governance?.isFrozen() ?? false));
	if (config.mail && governance) registry.install(createMail(governance.vault, config.mail));
	// 必须最后：审批只对它看到的参数有效，改写参数的 hook 都要排在它前面
	if (governance) registry.install(governance.extension);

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
	if (governance) for (const request of (await governance.start(harness, context)).cancelled) logApproval("cancelled", request);
	harness.resume();
	return { harness, root, governance };
}

/** 接上消息通道（Phase 3）之前，待批的调用只写日志；随急停一起取消的也要说，否则还有人等着批 */
function logApproval(state: "pending" | "cancelled", request: ApprovalRequest) {
	console.log(`approval ${state}`, JSON.stringify(request));
	return true;
}
