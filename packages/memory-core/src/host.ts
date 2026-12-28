import type { Api, Model, Usage } from "@earendil-works/pi-ai";

/** Why a model could not be used, when it is about that model: the next one is asked instead. */
export type FailureCode = "auth" | "quota" | "rate_limit" | "context_limit";

export class ModelFailure extends Error {
	readonly code: FailureCode;
	constructor(code: FailureCode, message: string = code, options?: ErrorOptions) {
		super(message, options);
		this.name = "ModelFailure";
		this.code = code;
	}
}

/** What memory-core needs from whoever runs it. */
export interface MemoryHost {
	/** In order of preference. */
	readonly models: readonly Model<Api>[];
	/**
	 * One answer from one model. Throws a `ModelFailure` when the next model should be asked, anything else to give up
	 * for now. A refusal is an answer, even an empty one: what cannot be answered is asked again a few times, then passed over.
	 * The place to charge a budget: every call passes here, also one whose answer turns out unusable.
	 */
	complete(model: Model<Api>, systemPrompt: string, input: string, signal: AbortSignal): Promise<{ text: string; usage: Usage }>;
	/** Asked before every model call: false once the budget is spent or the suite is frozen. */
	allow(): boolean;
}

/** An answer from the first model that can give one, or undefined when the host allows no call. */
export async function ask(host: MemoryHost, systemPrompt: string, input: string, signal: AbortSignal): Promise<{ text: string; usage: Usage } | undefined> {
	let failure: unknown = new Error("memory-core has no model to ask");
	for (const model of host.models) {
		signal.throwIfAborted();
		if (!host.allow()) return undefined;
		try {
			return await host.complete(model, systemPrompt, input, signal);
		} catch (error) {
			if (!(error instanceof ModelFailure)) throw error;
			failure = error;
		}
	}
	throw failure;
}

/** A model's reply is not the JSON it was asked for. */
export class UnreadableReply extends Error {
	override name = "UnreadableReply";
}

/** The list under `key` in the JSON object a reply holds, whatever stands around the object. */
export function listIn(reply: string, key: string): Record<string, unknown>[] {
	let value: unknown;
	try {
		value = JSON.parse(reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1))[key];
	} catch (cause) {
		throw new UnreadableReply("the reply holds no JSON object", { cause });
	}
	if (!Array.isArray(value)) throw new UnreadableReply(`the reply has no list "${key}"`);
	return value.filter((item) => item && typeof item === "object");
}
