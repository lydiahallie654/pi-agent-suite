// A Harness with the governance extension and a scripted model, for the tests of this package.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createRegistry, defineTask, Harness, SubmissionSettled } from "@earendil-works/pi-durable";
import type { ConversationId, Extension, TaskId } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createGovernance, externalTool } from "./index.ts";
import type { ApprovalRequest, Governance, GovernanceOptions } from "./index.ts";

export { context };

/** The model asks for one tool call. */
export const calls = (name: string, args: Record<string, string>): FauxResponseStep => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

/** The model answers, and `seen` gets the text of the last tool result it was shown. */
export const answers = (seen: (text: string) => void = () => {}): FauxResponseStep => (request) => {
	const last = request.messages.findLast(({ role }) => role === "toolResult");
	seen(JSON.stringify(last?.content));
	return fauxAssistantMessage("done");
};

export type Opened = { harness: Harness; governance: Governance; root: Awaited<ReturnType<Harness["root"]>>; go(requestId?: string): ReturnType<Awaited<ReturnType<Harness["root"]>>["submit"]> };

/** Those that a test opened. One that it leaves open, as when it fails, would keep the process from ending. */
const harnesses = new Set<Harness>();
export async function closeAll(): Promise<void> {
	await Promise.all(Array.from(harnesses, (harness) => harness.close(context)));
	harnesses.clear();
}

export async function open(home: string, model: FauxResponseStep[], extensions: Extension[], options: Partial<GovernanceOptions> & { now?: () => number } = {}): Promise<Opened> {
	const faux = fauxProvider();
	faux.setResponses(model);
	const models = createModels();
	models.setProvider(faux.provider);
	const { provider, id: modelId } = faux.getModel();

	const governance = createGovernance({
		home,
		notify: options.notify ?? (async (request) => (append(home, "notified", request.key), true)),
		restoreSchedules: options.restoreSchedules ?? (async () => append(home, "restored", "schedules")),
	});
	const registry = createRegistry();
	registry.install(createCodemodeExtension({ sandbox: new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 }) }));
	for (const extension of extensions) registry.install(extension);
	registry.install(governance.extension);

	const harness = await Harness.open(await openNodeSqliteStorage(join(home, "durable.sqlite")), { models, registry, ...(options.now && { now: options.now }) }, context);
	harnesses.add(harness);
	const root = await harness.root(context, { agent: { model: { provider, modelId } } });
	return { harness, governance, root, go: (requestId = "request-1") => root.submit({ type: "input", content: "go", requestId }, context) };
}

/** Sends a message out: here, a line in a file. */
export const sendTool = (home: string, { then = async () => {}, callers = ["model", "tools"], level = "L3" }: { then?: (stopped: AbortSignal) => Promise<void>; callers?: ("model" | "tools")[]; level?: "L2" | "L3" } = {}) =>
	externalTool({
		callers,
		name: "send",
		description: "Send a message",
		level,
		preview: ({ to }: { to: string }) => `Send a message to ${to}`,
		parameters: { type: "object", properties: { to: { type: "string" } }, required: ["to"] },
		execute: async ({ to }: { to: string }, _api, { abortSignal }) => {
			append(home, "sent", to);
			await then(abortSignal!);
			return { output: [{ type: "text", text: `sent to ${to}` }] };
		},
	});

/** Delegated work: tells `to` when the conversation that it waits for has ended. `next` waits for that one. */
export const Reporter = defineTask<{ to: ConversationId; next?: TaskId }, { phase: "wait" } | { phase: "report" }, null>({
	name: "test.reporter",
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: {
		wait: (_task, runtime, ctx) => runtime.commit(() => ({ status: "sleeping", signals: [SubmissionSettled.key("ended")], checkpoint: { phase: "report" } }), ctx),
		report: async (task, runtime, ctx) => {
			const { to, next } = task.input;
			await (await runtime.conversation(to, ctx))!.submit({ type: "input", content: "it ended", requestId: `report:${task.id}`, ...(next && { notify: { taskId: next, key: "ended" } }) }, ctx);
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
		},
	},
	abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

export const append = (home: string, file: string, line: string): void => appendFileSync(join(home, file), `${line}\n`);
export const lines = (home: string, file: string): string[] => (existsSync(join(home, file)) ? readFileSync(join(home, file), "utf8").trimEnd().split("\n") : []);

/** Gives up before the test does: a test that times out does not stop what it started, so the process would go on waiting. */
export async function eventually<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
	const end = Date.now() + 3_000;
	for (;;) {
		const value = await read();
		if (value !== undefined) return value;
		assert.ok(Date.now() < end, `still waiting for ${read}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** The one call that waits for a person, once nothing runs: a restart runs the hooks of a waiting call again. */
export function waiting({ harness, governance }: Opened): Promise<ApprovalRequest> {
	harness.resume();
	return eventually(async () => (harness.wake().active ? undefined : (await governance.pending(harness, context))[0]));
}
