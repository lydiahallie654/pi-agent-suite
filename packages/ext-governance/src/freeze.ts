// The kill switch and what it stops, without Pi Durable.
import { existsSync, rmSync, writeFileSync } from "node:fs";

/** On as long as its file exists, so it holds across restarts, and a person can also set it by hand. */
export class KillSwitch {
	readonly #path: string;

	constructor(path: string) {
		this.#path = path;
	}

	get on(): boolean {
		return existsSync(this.#path);
	}

	/** On disk when it returns. */
	set(): void {
		writeFileSync(this.#path, "", { flush: true });
	}

	clear(): void {
		rmSync(this.#path, { force: true });
	}
}

/** What decides whether a freeze stops a task: fields of its durable record, and the state that `inspect()` works out. */
type LiveTask<Id, Conversation> = {
	readonly id: Id;
	readonly kind: string;
	readonly conversationId: Conversation;
	readonly owner?: Id;
	readonly background: boolean;
	readonly abortRequested: boolean;
	/** Not the status on record: that says "waiting" also of a task that is about to go on, as what it waited for has ended. */
	readonly state: string;
};

/**
 * The conversations and background tasks with something running, queued, about to retry, or still being stopped. A
 * conversation in which only the calls of `asking` are left, which wait for a person, is not among them, since stopping
 * it would throw them away.
 */
export function toStop<Id, Conversation>(tasks: readonly LiveTask<Id, Conversation>[], asking: ReadonlySet<Id>) {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const conversations = new Set<Conversation>();
	const background = new Set<Id>();
	for (const task of tasks) {
		let top = task;
		while (top.owner !== undefined && byId.has(top.owner)) top = byId.get(top.owner)!;
		if (!task.abortRequested && (asking.has(task.id) || isStill(task, top.background))) continue;
		if (top.background) background.add(top.id);
		else conversations.add(top.conversationId);
	}
	return { conversations, background };
}

function isStill({ kind, state }: LiveTask<unknown, unknown>, background: boolean): boolean {
	if (state !== "sleeping") return state === "waiting";
	// Pi's own tasks sleep before a retry, except the clock of a code mode script with a time limit. The suite's background
	// tasks sleep until their next time, and look at the switch when they wake.
	return kind.startsWith("pi.") ? kind === "pi.codemode.deadline" : background;
}
