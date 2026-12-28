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

/** The fields of a durable task record that decide whether a freeze stops it. */
type LiveTask<Id, Conversation> = {
	readonly id: Id;
	readonly kind: string;
	readonly conversationId: Conversation;
	readonly owner?: Id;
	readonly background: boolean;
	readonly state: { readonly status: string; readonly signals?: readonly { readonly signal: string }[] };
};

/**
 * The conversations and background tasks with something running, queued, or about to retry. A conversation that only
 * waits for `approval`s is not among them, since stopping it would throw them away. Nor is a background task that sleeps
 * until its next time: it looks at the switch when it wakes.
 */
export function toStop<Id, Conversation>(tasks: readonly LiveTask<Id, Conversation>[], approval: string) {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const conversations = new Set<Conversation>();
	const background = new Set<Id>();
	for (const task of tasks) {
		let top = task;
		while (top.owner !== undefined && byId.has(top.owner)) top = byId.get(top.owner)!;
		if (isStill(task, top.background, approval)) continue;
		if (top.background) background.add(top.id);
		else conversations.add(top.conversationId);
	}
	return { conversations, background };
}

function isStill({ kind, state }: LiveTask<unknown, unknown>, background: boolean, approval: string): boolean {
	if (state.status !== "sleeping") return state.status === "waiting";
	// The clock of a code mode script with a time limit, beside the approval that the script waits for.
	return background || kind === "pi.codemode.deadline" || state.signals?.some(({ signal }) => signal === approval) === true;
}
