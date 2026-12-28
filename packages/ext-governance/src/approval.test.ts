import assert from "node:assert/strict";
import { test } from "node:test";
import { argsDigest, judge } from "./approval.ts";

test("the digest follows the arguments, not the order of their keys", () => {
	assert.equal(argsDigest({ to: "bob", cc: { a: 1, b: [1, 2] } }), argsDigest({ cc: { b: [1, 2], a: 1 }, to: "bob" }));
	assert.notEqual(argsDigest({ to: "bob" }), argsDigest({ to: "ann" }));
	assert.notEqual(argsDigest({ to: ["a", "b"] }), argsDigest({ to: ["b", "a"] }));
});

test("only an allowing answer lets a call through", () => {
	assert.equal(judge(undefined), "ask");
	assert.equal(judge({ kind: "value", value: { allow: true } }), "allow");
	assert.deepEqual(judge({ kind: "value", value: { allow: false } }), { block: "APPROVAL_DENIED" });
	assert.deepEqual(judge({ kind: "expired" }), { block: "APPROVAL_EXPIRED" });
});
