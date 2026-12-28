// The rules of an approval, without Pi Durable.
import { createHash } from "node:crypto";

export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

/** What a person decided about one call, or that its time ran out. */
export type Answer = { readonly kind: "value"; readonly value: { readonly allow: boolean } } | { readonly kind: "expired" };

/** Names the question a person is asked: an approval holds for exactly the arguments it was given for. */
export function argsDigest(args: unknown): string {
	return createHash("sha256").update(JSON.stringify(sorted(args))).digest("hex").slice(0, 16);
}

export function judge(answer: Answer | undefined): "ask" | "allow" | { readonly block: string } {
	if (answer === undefined) return "ask";
	if (answer.kind === "expired") return { block: "APPROVAL_EXPIRED" };
	return answer.value.allow ? "allow" : { block: "APPROVAL_DENIED" };
}

function sorted(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sorted);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => [key, sorted(item)]));
}
