// The glue to Pi Durable. The rules are in approval.ts.
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineExtension, defineSignal, hook, ToolTask } from "@earendil-works/pi-durable";
import type { ConversationId, Extension, Harness, SignalResult, TaskId, TaskInspection, ToolRegistration } from "@earendil-works/pi-durable";
import { bool, obj } from "@earendil-works/pi-schema";
import { APPROVAL_TTL_MS, argsDigest, judge } from "./approval.ts";

const Approval = defineSignal({ name: "suite.approval", version: 1, schema: obj({ allow: bool() }) });

/** What a person has to know to approve or deny one call. `taskId` and `key` name it in `decide()`. */
export type ApprovalRequest = {
	readonly taskId: TaskId;
	readonly key: string;
	readonly conversationId: ConversationId;
	readonly tool: string;
	readonly level: "L2" | "L3";
	readonly preview: string;
	/** Epoch milliseconds; unanswered by then, the call is refused. */
	readonly until: number;
};

type Args<P extends object> = Parameters<ToolRegistration<P>["execute"]>[0];

type External<Args> = {
	readonly level: "L2" | "L3";
	/** One call in plain words, for the person who approves it. */
	preview(args: Args): string;
};

/**
 * A tool whose effect outside cannot be taken back: every call waits for a person. It is never replay-safe, so a crash
 * after the effect left does not repeat it. A tool defined any other way runs without asking.
 */
export function externalTool<P extends object, D extends JsonValue = JsonValue, C extends JsonValue = JsonValue>(
	tool: Omit<ToolRegistration<P, D, C>, "replay"> & External<Args<P>>,
): ToolRegistration<P, D, C> {
	return { ...tool, replay: "unsafe" };
}

export type GovernanceOptions = {
	/**
	 * Tell the user that a call waits. False or a throw: it waits all the same, and the next wake tells again. Set a
	 * timeout: until this settles, the call is not in `pending()` and cannot be stopped.
	 */
	readonly notify: (request: ApprovalRequest) => Promise<boolean>;
};

export type Governance = {
	/**
	 * Install it last: a later `beforeTool` hook could change arguments that a person has approved. It only guards the
	 * conversations that select it, so select it wherever there is an external tool.
	 */
	readonly extension: Extension;
	/** The calls that wait for a person. */
	pending(harness: Harness, context: Context): Promise<ApprovalRequest[]>;
	/** Deliver a person's answer. Checks nothing about who sends it: the caller does. */
	decide(harness: Harness, answer: { readonly taskId: TaskId; readonly key: string; readonly allow: boolean }, context: Context): Promise<SignalResult>;
};

export function createGovernance({ notify }: GovernanceOptions): Governance {
	const extension = defineExtension({
		name: "ext-governance",
		hooks: [
			hook(ToolTask, {
				// Runs again from the top on every wake and restart, so what must happen once is a memo.
				beforeTool: async (call, api, context) => {
					const agent = await api.agent(context);
					const tool = [...agent.tools, ...agent.callable].find(({ name }) => name === call.name) as (ToolRegistration & Partial<External<unknown>>) | undefined;
					if (tool?.level === undefined) return undefined;

					const key = argsDigest(call.arguments);
					const verdict = judge(await api.readSignal(Approval, key, context));
					if (verdict === "allow") return undefined;
					if (verdict !== "ask") return verdict;

					const question =
						(await api.memo<Question>(questionMemo(key), context)) ??
						(await api.memo<Question>(questionMemo(key), { tool: call.name, level: tool.level, preview: tool.preview!(call.arguments), until: api.now() + APPROVAL_TTL_MS }, context));
					const notified = `approval.notified.${key}`;
					if ((await api.memo<boolean>(notified, context)) === undefined) {
						let sent = false;
						try {
							sent = await notify({ taskId: api.taskId, key, conversationId: api.conversationId, ...question });
						} catch {
							// The call waits all the same. Thrown out of the hook, this would refuse it.
						}
						if (sent) await api.memo(notified, true, context);
					}
					return { sleep: { signals: [Approval.key(key)], until: question.until } };
				},
			}),
		],
	});

	return {
		extension,
		pending: async (harness, context) => (await harness.inspect(context)).tasks.flatMap((task) => requestOf(task) ?? []),
		decide: (harness, { taskId, key, allow }, context) => harness.signal(taskId, Approval, key, { allow }, context),
	};
}

/** What a waiting call keeps of its question. */
type Question = Pick<ApprovalRequest, "tool" | "level" | "preview" | "until">;

const questionMemo = (key: string) => `approval.question.${key}`;

function requestOf({ record }: TaskInspection): ApprovalRequest | undefined {
	if (record.state.status !== "sleeping") return undefined;
	const { signals, until } = record.state;
	const key = signals?.find(({ signal }) => signal === Approval.name)?.key;
	if (key === undefined) return undefined;
	return { taskId: record.id, key, conversationId: record.conversationId, ...(record.memos![questionMemo(key)] as Question), until: until! };
}
