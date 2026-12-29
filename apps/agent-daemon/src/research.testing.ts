// 只给测试用：startDaemon 装上 research 之前改它的工具，这样不必为测试给 daemon 加参数。
import { createRegistry, type Registry, type ToolRegistration } from "@earendil-works/pi-durable";

const registry = Object.getPrototypeOf(createRegistry()) as Registry;
const { install } = registry;

/** 对之后启动的 daemon 都有效，直到再调用一次；不传就是恢复原样 */
export function changeResearch(change: (tool: ToolRegistration) => object = () => ({})) {
	registry.install = function (extension) {
		install.call(this, extension.name === "research" ? { ...extension, tools: extension.tools!.map((tool) => ({ ...tool, ...change(tool) })) } : extension);
	};
}

/** 现在还没有要审批的工具（发邮件在 P2-10 装上），借 research 当一个 */
export const needsApproval = () => ({ level: "L2", preview: ({ question }: { question: string }) => question });
