// The glue to Pi Durable. The rules are in approval.ts, freeze.ts and vault.ts.
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineExtension, defineSignal, hook, LiveDoc, ToolTask } from "@earendil-works/pi-durable";
import type { ConversationId, Extension, Harness, HookApi, SignalResult, TaskId, TaskInspection, ToolRegistration } from "@earendil-works/pi-durable";
import { bool, obj } from "@earendil-works/pi-schema";
import { APPROVAL_TTL_MS, argsDigest, judge } from "./approval.ts";
import { KillSwitch, toStop } from "./freeze.ts";
import { Vault } from "./vault.ts";

const FROZEN = { block: "POLICY_DENIED: Suite frozen by kill switch" };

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
	/** The suite's directory, `~/.pi-agent-suite`; holds the kill switch and the vault. */
	readonly home: string;
	/**
	 * Tell the user that a call waits. False or a throw: it waits all the same, and the next wake tells again. Set a
	 * timeout: until this settles, the call cannot be stopped.
	 */
	readonly notify: (request: ApprovalRequest) => Promise<boolean>;
	/** Create the scheduled tasks that are missing. None that is there when this is called is still being stopped, and no other call of this runs. */
	readonly restoreSchedules: (harness: Harness, context: Context) => Promise<void>;
};

export type Governance = {
	/**
	 * Install it last: a later `beforeTool` hook could change arguments that a person has approved. It only guards the
	 * conversations that select it, so select it in every conversation that has tools: elsewhere, external tools run
	 * without approval, and a freeze does not refuse new calls.
	 */
	readonly extension: Extension;
	readonly vault: Vault;
	/** Call once after `Harness.open()`, before `resume()`: restores the schedules or, when frozen, does what `freeze()` does. */
	start(harness: Harness, context: Context): Promise<{ readonly cancelled: ApprovalRequest[] }>;
	isFrozen(): boolean;
	/**
	 * Stop everything and refuse every call until `unfreeze()`. Resolves once all has stopped. Calls that wait for
	 * approval stay, except those `cancelled` with a conversation that was also busy with something else.
	 */
	freeze(harness: Harness, context: Context): Promise<{ readonly cancelled: ApprovalRequest[] }>;
	/**
	 * Show the user `pending()` again after it: a call whose `notify` failed, and that a restart met while frozen, is not
	 * told again until the next restart.
	 */
	unfreeze(harness: Harness, context: Context): Promise<void>;
	/** The calls that wait for a person. */
	pending(harness: Harness, context: Context): Promise<ApprovalRequest[]>;
	/** Deliver a person's answer. Checks nothing about who sends it: the caller does. */
	decide(harness: Harness, answer: { readonly taskId: TaskId; readonly key: string; readonly allow: boolean }, context: Context): Promise<SignalResult | "frozen">;
};

export function createGovernance({ home, notify, restoreSchedules }: GovernanceOptions): Governance {
	const killSwitch = new KillSwitch(join(home, ".killswitch"));
	const vault = new Vault(join(home, "vault"));

	const extension = defineExtension({
		name: "ext-governance",
		hooks: [
			hook(ToolTask, {
				// Runs again from the top on every wake and restart, so what must happen once is a memo.
				beforeTool: async (call, api, context) => {
					const agent = await api.agent(context);
					const tool = [...agent.tools, ...agent.callable].find(({ name }) => name === call.name) as (ToolRegistration & Partial<External<unknown>>) | undefined;
					if (tool?.level === undefined) return killSwitch.on ? FROZEN : undefined;

					const key = argsDigest(call.arguments);
					const answer = await api.readSignal(Approval, key, context);
					const asked = await api.memo<Question>(questionMemo(key), context);
					// A restart, too, brings a waiting call back here: it goes on waiting.
					if (killSwitch.on) return asked && !answer ? wait(key, asked) : FROZEN;

					const verdict = judge(answer);
					if (verdict === "allow") return undefined;
					if (verdict !== "ask") return verdict;

					const question =
						asked ??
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
					return wait(key, question);
				},
				// Sees what a call leaves behind, also when it throws or is cut off. Not its output while it runs: `pi.live` shows that
				// to the user, never to the model.
				afterTool: async (_call, result, api, context) => {
					try {
						const swept = vault.redact(result);
						const end = swept.diagnostics?.at(-1);
						// Pi Durable says so of a call that a restart cut off, but not of one that was stopped. The model would just do it again.
						if (end?.code === "aborted" && (await hasStarted(api, context))) Object.assign(end, { message: `${end.message} and may have partially run` });
						// Into the same array: Pi Durable tells the model that it cut the output only as long as that is what a hook leaves.
						result.output?.splice(0, Infinity, ...swept.output!);
						return { ...swept, output: result.output };
					} catch {
						// A hook that throws would leave the result as it is.
						return { isError: true, output: [{ type: "text", text: "Output withheld: the vault cannot be read, so secrets in it cannot be found." }] };
					}
				},
			}),
		],
	});

	const pending: Governance["pending"] = async (harness, context) => (await harness.inspect(context)).tasks.flatMap((task) => requestOf(task) ?? []);

	// Those that a freeze, thawed before it was done, must not call `cancelled`: they may have gone out.
	const answered = new Set<string>();
	const decide: Governance["decide"] = async (harness, { taskId, key, allow }, context) => {
		if (killSwitch.on) return "frozen";
		const result = await harness.signal(taskId, Approval, key, { allow }, context);
		if (result === "delivered") answered.add(`${taskId}/${key}`);
		return result;
	};

	const freeze: Governance["freeze"] = async (harness, context) => {
		killSwitch.set();
		const before = await pending(harness, context);
		await stopAll(harness, context, killSwitch);
		// What a thaw just before was still creating.
		await restoring.catch(() => {});
		await stopAll(harness, context, killSwitch);
		const left = new Set((await pending(harness, context)).map(({ taskId }) => taskId));
		return { cancelled: before.filter(({ taskId, key }) => !left.has(taskId) && !answered.has(`${taskId}/${key}`)) };
	};

	// One at a time: `restoreSchedules` looks for what is missing, and then creates it.
	let restoring = Promise.resolve();
	const restore = (harness: Harness, context: Context) =>
		(restoring = restoring.catch(() => {}).then(async () => {
			const stopping = (await harness.inspect(context)).tasks.filter(({ record }) => record.background && record.abortRequested);
			await Promise.all(stopping.map(({ record }) => harness.waitForTask(record.id, context)));
			// Frozen again meanwhile: the next thaw does it.
			if (!killSwitch.on) await restoreSchedules(harness, context);
		}));

	return {
		extension,
		vault,
		start: async (harness, context) => {
			if (killSwitch.on) return freeze(harness, context);
			await restore(harness, context);
			return { cancelled: [] };
		},
		isFrozen: () => killSwitch.on,
		freeze,
		unfreeze: async (harness, context) => {
			killSwitch.clear();
			await restore(harness, context);
		},
		pending,
		decide,
	};
}

/**
 * Again until nothing is left: what stops can start something else, as a task that hands its result to a conversation
 * does. Unless the switch went off meanwhile: what runs then may run.
 */
async function stopAll(harness: Harness, context: Context, killSwitch: KillSwitch): Promise<void> {
	for (;;) {
		const { tasks } = await harness.inspect(context);
		const { conversations, background } = toStop(tasks.map(({ record, state }) => ({ ...record, state: state.kind })), new Set(tasks.flatMap((task) => requestOf(task)?.taskId ?? [])));
		const handles = await Promise.all(Array.from(conversations, (id) => harness.conversation(id, context)));
		if (!killSwitch.on || conversations.size + background.size === 0) return;
		// All at once: after a restart, the first abort sets everything going again that is not marked by then.
		await Promise.all([
			// Aborting a conversation leaves its background tasks running.
			...Array.from(background, async (id) => {
				await harness.abortTask(id, context);
				await harness.waitForTask(id, context);
			}),
			...handles.map((conversation) => conversation!.abort(context)),
		]);
		// Should this ever leave something alive, the loop would seize the process: no thaw, and tests that hang, not fail.
		await setImmediate();
	}
}

/**
 * Whether a call of the model got past its gate. Before that it is `pending`, or `sleeping` until it is approved. A script
 * that waits for its calls is `waiting`.
 */
async function hasStarted(api: HookApi, context: Context): Promise<boolean> {
	const { tools = [] } = (await api.snapshot(LiveDoc, api.conversationId, context))!;
	const status = tools.find(({ taskId }) => taskId === api.taskId)?.status;
	return status === "running" || status === "waiting";
}

/** What a waiting call keeps of its question. */
type Question = Pick<ApprovalRequest, "tool" | "level" | "preview" | "until">;

const wait = (key: string, { until }: Question) => ({ sleep: { signals: [Approval.key(key)], until } });

const QUESTION = "approval.question.";
const questionMemo = (key: string) => `${QUESTION}${key}`;

/**
 * The question that a call has open: the last one it asked, unless that has its answer. Not whether the task sleeps, as
 * it does not while `notify` runs, nor while a restart runs its hooks again.
 */
function requestOf({ record }: TaskInspection): ApprovalRequest | undefined {
	const memos = record.memos ?? {};
	const key = Object.keys(memos).findLast((name) => name.startsWith(QUESTION))?.slice(QUESTION.length);
	// Where Pi Durable keeps a delivered signal, from the delivery on.
	if (key === undefined || `pi.signal.${Approval.name}/${key}` in memos) return undefined;
	return { taskId: record.id, key, conversationId: record.conversationId, ...(memos[questionMemo(key)] as Question) };
}
